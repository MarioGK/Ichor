using System.Diagnostics;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

/// <summary>Runs the Git panel backend against real temporary repositories.</summary>
public sealed class LiveProjectGitServiceTests : IDisposable
{
    private static readonly ViewerContext Owner = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Owner);
    private static readonly ViewerContext Collaborator = Owner with { Role = WorkspaceRole.Collaborator };
    private static readonly ViewerContext Viewer = Owner with { Role = WorkspaceRole.Viewer };
    private static readonly ProjectId Project = new("project");
    private static readonly NoeGitTarget Api = new("api");

    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-git-panel-");
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly LiveProjectGitService _git;
    private readonly string _connection;

    private string Local(string path) => Path.Combine(_dir.FullName, path);

    public LiveProjectGitServiceTests()
    {
        _store = new SqliteLiveWorkspaceStore(Local("live.db"));
        _git = new LiveProjectGitService(_store, new LiveProjectRepoStore(_store), new NoeGitPanelOptions { WorktreeRoot = Local("worktrees") });
        _connection = new SqliteConnectionStringBuilder { DataSource = _store.DatabasePath, Pooling = false }.ToString();

        Directory.CreateDirectory(Local("api"));
        Git("api", "init", "-q", "-b", "main");
        Configure("api");
        File.WriteAllText(Local("api/App.cs"), "class App {}\n");
        File.WriteAllText(Local("api/Old.cs"), "class Old {}\n");
        Git("api", "add", "-A");
        Git("api", "commit", "-q", "-m", "init");

        Directory.CreateDirectory(Local("api/nested"));
        Sql("""
            INSERT INTO app_projects VALUES('ws','project','demo','Demo',$api,'#123456','active',1,1);
            INSERT INTO app_projects VALUES('other','foreign','other','Other',$api,'#123456','active',1,1);
            INSERT INTO app_project_repos VALUES
                ('a','ws','project','api',$api,NULL,'main',1,1),
                ('n','ws','project','nested',$nested,NULL,'main',0,2),
                ('f','other','foreign','api',$api,NULL,'main',1,1);
            """);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        // Git object files are read-only; Windows refuses to delete them until the attribute is cleared.
        foreach (var file in _dir.EnumerateFiles("*", SearchOption.AllDirectories))
        {
            try { file.Attributes = FileAttributes.Normal; }
            catch (IOException) { }
        }
        try { _dir.Delete(true); }
        catch (IOException) { }
    }

    [Fact]
    public async Task ListsOnlyTopLevelRepositoriesInViewerWorkspace()
    {
        var repos = await _git.ListRepositoriesAsync(Viewer, Project);
        Assert.Equal([("api", true), ("nested", false)], repos.Select(static r => (r.Alias, r.Available)));
        Assert.Null(await _git.GetStatusAsync(Owner, Project, new("nested")));
        Assert.Null(await _git.GetStatusAsync(Owner, new ProjectId("foreign"), Api));
        Assert.Null(await _git.GetStatusAsync(Owner, Project, new("api", "wt-0000000000000000")));
    }

    [Fact]
    public async Task StatusAndDiffReflectWorkingTreeChanges()
    {
        File.WriteAllText(Local("api/App.cs"), "class App { int X; }\n");
        File.Delete(Local("api/Old.cs"));
        File.WriteAllText(Local("api/New file.md"), "# New\nline\n");

        var status = await _git.GetStatusAsync(Viewer, Project, Api);
        Assert.NotNull(status);
        Assert.Equal("main", status.Branch);
        Assert.True(status.IsDefaultBranch);
        Assert.False(status.HasRemote);
        Assert.Equal(
            [("App.cs", NoeGitChangeKind.Modified), ("New file.md", NoeGitChangeKind.Untracked), ("Old.cs", NoeGitChangeKind.Deleted)],
            status.Changes.OrderBy(static c => c.Path, StringComparer.Ordinal).Select(static c => (c.Path, c.Kind)));
        var app = status.Changes.Single(static c => c.Path == "App.cs");
        Assert.Equal<(int?, int?)>((1, 1), (app.Additions, app.Deletions));

        var diff = await _git.GetFileDiffAsync(Viewer, Project, Api, "App.cs");
        Assert.NotNull(diff);
        Assert.Equal("class App {}\n", diff.Original);
        Assert.Equal("class App { int X; }\n", diff.Modified);
        Assert.Contains("-class App {}", diff.Patch, StringComparison.Ordinal);
        Assert.Contains("+class App { int X; }", diff.Patch, StringComparison.Ordinal);

        var added = await _git.GetFileDiffAsync(Viewer, Project, Api, "New file.md");
        Assert.Equal(("", "# New\nline\n"), (added!.Original, added.Modified));
        Assert.Contains("@@ -0,0 +1,2 @@", added.Patch, StringComparison.Ordinal);

        var deleted = await _git.GetFileDiffAsync(Viewer, Project, Api, "Old.cs");
        Assert.Equal(("class Old {}\n", ""), (deleted!.Original, deleted.Modified));

        // Only paths reported by status can be read: no arbitrary files, traversal or .git internals.
        Assert.Null(await _git.GetFileDiffAsync(Viewer, Project, Api, "../live.db"));
        Assert.Null(await _git.GetFileDiffAsync(Viewer, Project, Api, ".git/config"));
        Assert.Null(await _git.GetFileDiffAsync(Viewer, Project, Api, "Unchanged.cs"));
    }

    [Fact]
    public async Task ViewerCanReadButNotMutate()
    {
        File.WriteAllText(Local("api/App.cs"), "changed\n");
        var result = await _git.RunAsync(Viewer, Project, new(NoeGitAction.StageAll, Api));
        Assert.Equal("forbidden", result.Code);
        Assert.False((await _git.GetStatusAsync(Viewer, Project, Api))!.HasStaged);
    }

    [Fact]
    public async Task StageUnstageAndCommitRequireExplicitIntentOnDefaultBranch()
    {
        File.WriteAllText(Local("api/App.cs"), "changed\n");
        File.WriteAllText(Local("api/Extra.cs"), "extra\n");

        Assert.Equal("invalid_paths", (await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Stage, Api, Paths: ["../outside"]))).Code);
        Assert.True((await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Stage, Api, Paths: ["App.cs"]))).Ok);
        var status = await _git.GetStatusAsync(Collaborator, Project, Api);
        Assert.True(status!.Changes.Single(static c => c.Path == "App.cs").Staged);
        Assert.False(status.Changes.Single(static c => c.Path == "Extra.cs").Staged);

        Assert.True((await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Unstage, Api, Paths: ["App.cs"]))).Ok);
        Assert.False((await _git.GetStatusAsync(Collaborator, Project, Api))!.HasStaged);
        Assert.Equal("nothing_staged", (await _git.RunAsync(Collaborator, Project,
            new(NoeGitAction.Commit, Api, Message: "x", ConfirmDefaultBranch: true))).Code);

        Assert.True((await _git.RunAsync(Collaborator, Project, new(NoeGitAction.StageAll, Api))).Ok);
        var unconfirmed = await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Commit, Api, Message: "Update app"));
        Assert.Equal("confirm_default_branch", unconfirmed.Code);
        Assert.Equal("invalid_message", (await _git.RunAsync(Collaborator, Project,
            new(NoeGitAction.Commit, Api, Message: "   ", ConfirmDefaultBranch: true))).Code);

        var committed = await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Commit, Api, Message: "Update app", ConfirmDefaultBranch: true));
        Assert.True(committed.Ok, committed.Message);
        Assert.Empty((await _git.GetStatusAsync(Collaborator, Project, Api))!.Changes);
        Assert.Equal("Update app", Git("api", "log", "-1", "--format=%s").Trim());

        var audit = Sql("SELECT group_concat(action || ':' || detail, ',') FROM app_audit_log WHERE action LIKE 'git.%'") as string;
        Assert.Contains("git.commit:confirm_default_branch", audit, StringComparison.Ordinal);
        Assert.Contains("git.commit:ok", audit, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BranchesCanBeCreatedAndCheckedOutButOnlyExistingOnes()
    {
        var created = await _git.RunAsync(Collaborator, Project, new(NoeGitAction.CreateBranch, Api, Branch: "feature/panel", BaseBranch: "main"));
        Assert.True(created.Ok, created.Message);
        Assert.Equal("feature/panel", (await _git.GetStatusAsync(Collaborator, Project, Api))!.Branch);

        Assert.Equal("invalid_branch", (await _git.RunAsync(Collaborator, Project, new(NoeGitAction.CreateBranch, Api, Branch: "--force"))).Code);
        Assert.Equal("invalid_branch", (await _git.RunAsync(Collaborator, Project, new(NoeGitAction.CreateBranch, Api, Branch: "main"))).Code);
        Assert.Equal("invalid_base", (await _git.RunAsync(Collaborator, Project,
            new(NoeGitAction.CreateBranch, Api, Branch: "x", BaseBranch: "HEAD~1"))).Code);
        Assert.Equal("invalid_branch", (await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Checkout, Api, Branch: "nope"))).Code);

        var branches = await _git.ListBranchesAsync(Viewer, Project, Api);
        Assert.Equal(["feature/panel", "main"], branches.Select(static b => b.Name).Order(StringComparer.Ordinal));
        Assert.True(branches.Single(static b => b.Name == "main").IsDefault);
        Assert.True(branches.Single(static b => b.Name == "feature/panel").IsCurrent);

        Assert.True((await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Checkout, Api, Branch: "main"))).Ok);
        Assert.Equal("main", (await _git.GetStatusAsync(Collaborator, Project, Api))!.Branch);
    }

    [Fact]
    public async Task OwnerCreatesManagedWorktreeThatCanBeTargetedById()
    {
        Assert.Equal("forbidden", (await _git.RunAsync(Collaborator, Project,
            new(NoeGitAction.CreateWorktree, Api, WorktreeName: "fix-it"))).Code);
        Assert.Equal("invalid_worktree_name", (await _git.RunAsync(Owner, Project,
            new(NoeGitAction.CreateWorktree, Api, WorktreeName: "../escape"))).Code);

        var created = await _git.RunAsync(Owner, Project, new(NoeGitAction.CreateWorktree, Api, WorktreeName: "fix-it"));
        Assert.True(created.Ok, created.Message);
        Assert.NotNull(created.WorktreeId);
        Assert.True(File.Exists(Local("worktrees/project/api/fix-it/App.cs")));

        var worktrees = await _git.ListWorktreesAsync(Viewer, Project, "api");
        Assert.Equal(2, worktrees.Count);
        Assert.True(worktrees.Single(static w => w.IsMain).Branch == "main");
        var linked = worktrees.Single(static w => !w.IsMain);
        Assert.Equal((created.WorktreeId, "fix-it", "noe/fix-it", true), (linked.Id, linked.Name, linked.Branch, linked.Managed));

        File.WriteAllText(Local("worktrees/project/api/fix-it/App.cs"), "worktree change\n");
        var wtStatus = await _git.GetStatusAsync(Owner, Project, new("api", linked.Id));
        Assert.Equal("noe/fix-it", wtStatus!.Branch);
        Assert.Equal(["App.cs"], wtStatus.Changes.Select(static c => c.Path));
        Assert.Empty((await _git.GetStatusAsync(Owner, Project, Api))!.Changes);

        // The branch checked out in the worktree can't be switched to from the main checkout.
        var mainBranches = await _git.ListBranchesAsync(Owner, Project, Api);
        Assert.True(mainBranches.Single(static b => b.Name == "noe/fix-it").CheckedOutElsewhere);
        Assert.Equal("branch_in_worktree", (await _git.RunAsync(Owner, Project, new(NoeGitAction.Checkout, Api, Branch: "noe/fix-it"))).Code);
        Assert.Equal("worktree_exists", (await _git.RunAsync(Owner, Project,
            new(NoeGitAction.CreateWorktree, Api, Branch: "other", WorktreeName: "fix-it"))).Code);
    }

    [Fact]
    public async Task PushPublishesToOriginAndPullFastForwardsOnly()
    {
        Git("", "init", "-q", "--bare", "-b", "main", Local("remote.git"));
        Git("api", "remote", "add", "origin", Local("remote.git"));
        Assert.True((await _git.RunAsync(Owner, Project, new(NoeGitAction.CreateBranch, Api, Branch: "topic"))).Ok);
        File.WriteAllText(Local("api/App.cs"), "topic\n");
        Assert.True((await _git.RunAsync(Owner, Project, new(NoeGitAction.StageAll, Api))).Ok);
        Assert.True((await _git.RunAsync(Owner, Project, new(NoeGitAction.Commit, Api, Message: "topic work"))).Ok);

        Assert.Equal("forbidden", (await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Push, Api))).Code);
        var published = await _git.RunAsync(Owner, Project, new(NoeGitAction.Push, Api));
        Assert.True(published.Ok, published.Message);
        var status = await _git.GetStatusAsync(Owner, Project, Api);
        Assert.Equal(("origin/topic", 0, 0), (status!.Upstream, status.Ahead, status.Behind));
        Assert.Equal(Git("api", "rev-parse", "HEAD"), Git("", "--git-dir", Local("remote.git"), "rev-parse", "refs/heads/topic"));

        // Advance the remote from a second clone, then fast-forward.
        Git("", "clone", "-q", "-b", "topic", Local("remote.git"), Local("clone"));
        Configure("clone");
        File.WriteAllText(Local("clone/Remote.cs"), "remote\n");
        Git("clone", "add", "-A");
        Git("clone", "commit", "-q", "-m", "remote work");
        Git("clone", "push", "-q", "origin", "topic");

        Assert.True((await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Fetch, Api))).Ok);
        Assert.Equal(1, (await _git.GetStatusAsync(Owner, Project, Api))!.Behind);
        var pulled = await _git.RunAsync(Collaborator, Project, new(NoeGitAction.Pull, Api));
        Assert.True(pulled.Ok, pulled.Message);
        Assert.True(File.Exists(Local("api/Remote.cs")));
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection(_connection);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("$api", Local("api"));
        cmd.Parameters.AddWithValue("$nested", Local("api/nested"));
        return cmd.ExecuteScalar();
    }

    private void Configure(string repo)
    {
        Directory.CreateDirectory(Local("hooks"));
        Git(repo, "config", "user.name", "Test");
        Git(repo, "config", "user.email", "test@example.invalid");
        Git(repo, "config", "commit.gpgsign", "false");
        Git(repo, "config", "core.hooksPath", Local("hooks"));
    }

    private string Git(string repo, params string[] args)
    {
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = repo.Length == 0 ? _dir.FullName : Local(repo),
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };
        foreach (var arg in args) start.ArgumentList.Add(arg);
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEnd();
        process.WaitForExit();
        Assert.True(process.ExitCode == 0, $"git {string.Join(' ', args)} failed: {stderr}");
        return stdout.Result;
    }
}
