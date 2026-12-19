using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

public sealed class NoeGitPanelOptions
{
    /// <summary>Directory under which the Git panel creates worktrees; defaults to <c>~/.noe/worktrees</c>.</summary>
    public string? WorktreeRoot { get; set; }
}

/// <summary>
/// Git panel backend over a Project's attached repositories. Repositories are looked up by alias inside the viewer's
/// workspace, worktrees by an opaque id among the ones <c>git worktree list</c> reports for that repository, and file paths
/// must appear in the current status. Only fixed git argument vectors run; nothing is forced, rebased or discarded.
/// </summary>
public sealed class LiveProjectGitService(SqliteLiveWorkspaceStore store, LiveProjectRepoStore repos, NoeGitPanelOptions? options = null)
    : INoeProjectGitService
{
    private const int MaxFileBytes = 1024 * 1024;
    private static readonly TimeSpan ReadTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan LocalTimeout = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan NetworkTimeout = TimeSpan.FromMinutes(3);
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> Locks = new(StringComparer.Ordinal);
    private static readonly UTF8Encoding Utf8 = new(false, false);

    private string ManagedRoot => Path.TrimEndingDirectorySeparator(Path.GetFullPath(
        options?.WorktreeRoot is { Length: > 0 } configured
            ? configured
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".noe", "worktrees")));

    public async Task<IReadOnlyList<NoeGitRepository>> ListRepositoriesAsync(ViewerContext viewer, ProjectId projectId,
        CancellationToken ct = default)
    {
        if (!NoeGitPolicy.CanRead(viewer)) return [];
        var list = new List<NoeGitRepository>();
        foreach (var repo in Repositories(viewer, projectId).Where(static r => r.Alias != "drive"))
            list.Add(new NoeGitRepository(repo.Alias, repo.DefaultBranch, repo.IsPrimary, await RepoRootAsync(repo, ct) is not null));
        return list;
    }

    public async Task<NoeGitStatus?> GetStatusAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
        CancellationToken ct = default)
    {
        if (await ResolveAsync(viewer, projectId, target, ct) is not { } scope) return null;
        return await StatusAsync(scope, ct);
    }

    public async Task<NoeGitFileDiff?> GetFileDiffAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, string path,
        CancellationToken ct = default)
    {
        if (await ResolveAsync(viewer, projectId, target, ct) is not { } scope || await StatusAsync(scope, ct) is not { } status)
            return null;
        if (status.Changes.FirstOrDefault(c => c.Path == path) is not { } change) return null;

        string original = string.Empty;
        bool binary = false, tooLarge = false;
        var headPath = change.OriginalPath ?? change.Path;
        if (status.HeadOid is not null && change.Kind is not (NoeGitChangeKind.Added or NoeGitChangeKind.Untracked))
        {
            var blob = await Git(scope.WorkDir, ["cat-file", "blob", $"HEAD:{headPath}"], ReadTimeout, ct, readOnly: true);
            if (blob.ExitCode == 0)
                (original, binary, tooLarge) = Text(blob.Stdout, blob.Truncated);
        }

        string modified = string.Empty;
        if (change.Kind != NoeGitChangeKind.Deleted && ReadWorkingFile(scope.WorkDir, change.Path) is { } bytes)
        {
            var (text, isBinary, isLarge) = bytes.Length > MaxFileBytes ? (string.Empty, false, true) : Text(Utf8.GetString(bytes), false);
            modified = text;
            binary |= isBinary;
            tooLarge |= isLarge;
        }

        string patch;
        if (change.Kind == NoeGitChangeKind.Untracked)
            patch = binary || tooLarge ? $"Binary or large new file {change.Path}\n" : SyntheticAddPatch(change.Path, modified);
        else
        {
            string[] paths = change.OriginalPath is { } old ? [change.Path, old] : [change.Path];
            string[] args = status.HeadOid is null
                ? ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "--", .. paths]
                : ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "HEAD", "--", .. paths];
            var diff = await Git(scope.WorkDir, args, ReadTimeout, ct, readOnly: true);
            patch = diff.ExitCode == 0 ? diff.Stdout : string.Empty;
            if (diff.Truncated || patch.Length > MaxFileBytes)
                patch = patch[..Math.Min(patch.Length, MaxFileBytes)] + "\n… patch truncated\n";
        }

        if (binary || tooLarge)
            (original, modified) = (string.Empty, string.Empty);
        return new NoeGitFileDiff(change.Path, original, modified, patch, binary, tooLarge);
    }

    public async Task<IReadOnlyList<NoeGitBranch>> ListBranchesAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
        CancellationToken ct = default)
    {
        if (await ResolveAsync(viewer, projectId, target, ct) is not { } scope) return [];
        return await BranchesAsync(scope, ct);
    }

    public async Task<IReadOnlyList<NoeGitWorktree>> ListWorktreesAsync(ViewerContext viewer, ProjectId projectId, string repo,
        CancellationToken ct = default)
    {
        if (await ResolveAsync(viewer, projectId, new NoeGitTarget(repo), ct) is not { } scope) return [];
        var managed = ManagedRoot + Path.DirectorySeparatorChar;
        return (await WorktreeEntriesAsync(scope.RepoRoot, ct))
            .Where(static e => !e.Bare)
            .Select(e => new NoeGitWorktree(
                WorktreeId(e.Path),
                Path.GetFileName(Path.TrimEndingDirectorySeparator(e.Path)),
                e.Branch,
                e.HeadOid,
                IsMain: SamePath(e.Path, scope.RepoRoot),
                Managed: Normalize(e.Path).StartsWith(managed, StringComparison.Ordinal),
                e.Locked,
                e.Prunable))
            .ToArray();
    }

    public async Task<NoeGitActionResult> RunAsync(ViewerContext viewer, ProjectId projectId, NoeGitActionRequest request,
        CancellationToken ct = default)
    {
        if (!NoeGitPolicy.CanRun(viewer, request.Action))
            return NoeGitActionResult.Fail("forbidden", request.Action is NoeGitAction.Push or NoeGitAction.CreateWorktree
                ? "Only workspace owners can do this."
                : "Your role can't change this repository.");
        if (await ResolveAsync(viewer, projectId, request.Target, ct) is not { } scope)
            return NoeGitActionResult.Fail("repo_unavailable", "Repository or worktree is not available.");

        var gate = Locks.GetOrAdd(scope.RepoRoot, static _ => new SemaphoreSlim(1, 1));
        if (!await gate.WaitAsync(TimeSpan.FromSeconds(5), ct))
            return NoeGitActionResult.Fail("busy", "Another Git action is running on this repository.");
        NoeGitActionResult result;
        try
        {
            result = await RunLockedAsync(scope, request, ct);
        }
        finally
        {
            gate.Release();
        }

        Audit(viewer, projectId, scope, request, result);
        return result;
    }

    private async Task<NoeGitActionResult> RunLockedAsync(Scope scope, NoeGitActionRequest request, CancellationToken ct)
    {
        if (await StatusAsync(scope, ct) is not { } status)
            return NoeGitActionResult.Fail("status_failed", "Could not read Git status.");

        if (NoeGitPolicy.RequiresDefaultBranchConfirmation(request.Action, status) && !request.ConfirmDefaultBranch)
            return NoeGitActionResult.Fail("confirm_default_branch",
                $"You're on the default branch “{status.DefaultBranch}”. Confirm to continue.");

        switch (request.Action)
        {
            case NoeGitAction.Fetch:
                return Outcome(await Git(scope.WorkDir, ["fetch", "--prune", "--no-recurse-submodules"], NetworkTimeout, ct), "Fetched.");

            case NoeGitAction.Pull:
                if (status.IsDetached || status.Upstream is null)
                    return NoeGitActionResult.Fail("no_upstream", "Branch has no upstream to pull from.");
                return Outcome(await Git(scope.WorkDir, ["pull", "--ff-only", "--no-rebase", "--no-recurse-submodules"], NetworkTimeout, ct),
                    "Pulled (fast-forward).");

            case NoeGitAction.Push:
            {
                if (status.Branch is not { } branch)
                    return NoeGitActionResult.Fail("detached_head", "Check out a branch before pushing.");
                if (status.Upstream is not null)
                    return Outcome(await Git(scope.WorkDir, ["-c", "push.default=upstream", "push", "--porcelain"], NetworkTimeout, ct),
                        $"Pushed {branch}.");
                if (!await HasRemoteAsync(scope.WorkDir, "origin", ct))
                    return NoeGitActionResult.Fail("no_remote", "Add an \"origin\" remote before pushing.");
                return Outcome(await Git(scope.WorkDir,
                        ["push", "--porcelain", "--set-upstream", "origin", $"refs/heads/{branch}:refs/heads/{branch}"], NetworkTimeout, ct),
                    $"Pushed {branch} and set upstream to origin/{branch}.");
            }

            case NoeGitAction.Stage:
            case NoeGitAction.Unstage:
            {
                if (request.Paths is not { Count: > 0 and <= NoeGitParsing.MaxChanges } paths)
                    return NoeGitActionResult.Fail("invalid_paths", "Pick at least one changed file.");
                var selected = new List<string>();
                foreach (var path in paths.Distinct(StringComparer.Ordinal))
                {
                    if (status.Changes.FirstOrDefault(c => c.Path == path) is not { } change)
                        return NoeGitActionResult.Fail("invalid_paths", "Only files in the current status can be staged or unstaged.");
                    selected.Add(change.Path);
                    if (change.OriginalPath is { } old) selected.Add(old);
                }
                string[] args = request.Action == NoeGitAction.Stage
                    ? ["add", "--", .. selected]
                    : status.HeadOid is null
                        ? ["rm", "--cached", "-q", "--ignore-unmatch", "--", .. selected]
                        : ["restore", "--staged", "--", .. selected];
                return Outcome(await Git(scope.WorkDir, args, LocalTimeout, ct),
                    $"{(request.Action == NoeGitAction.Stage ? "Staged" : "Unstaged")} {paths.Count} file(s).");
            }

            case NoeGitAction.StageAll:
                return Outcome(await Git(scope.WorkDir, ["add", "-A"], LocalTimeout, ct), "Staged all changes.");

            case NoeGitAction.UnstageAll:
                return Outcome(await Git(scope.WorkDir, status.HeadOid is null
                    ? ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", "."]
                    : ["reset", "-q"], LocalTimeout, ct), "Unstaged all changes.");

            case NoeGitAction.Commit:
            {
                if (!NoeGitParsing.IsValidCommitMessage(request.Message))
                    return NoeGitActionResult.Fail("invalid_message", "Write a commit message.");
                if (status.HasConflicts)
                    return NoeGitActionResult.Fail("conflicts", "Resolve conflicts before committing.");
                if (!status.HasStaged)
                    return NoeGitActionResult.Fail("nothing_staged", "Stage changes before committing.");
                var commit = await Git(scope.WorkDir, ["commit", "-q", "--cleanup=strip", "-m", request.Message!], LocalTimeout, ct);
                if (!commit.Ok) return Outcome(commit, "");
                var head = await Git(scope.WorkDir, ["rev-parse", "--short", "HEAD"], ReadTimeout, ct, readOnly: true);
                return NoeGitActionResult.Success($"Committed {head.Stdout.Trim()} on {status.Branch ?? "detached HEAD"}.");
            }

            case NoeGitAction.Checkout:
            {
                var branches = await BranchesAsync(scope, ct);
                if (request.Branch is not { } name || branches.FirstOrDefault(b => b.Name == name) is not { } branch)
                    return NoeGitActionResult.Fail("invalid_branch", "Pick an existing local branch.");
                if (branch.IsCurrent) return NoeGitActionResult.Success($"Already on {name}.");
                if (branch.CheckedOutElsewhere)
                    return NoeGitActionResult.Fail("branch_in_worktree", $"{name} is checked out in another worktree.");
                return Outcome(await Git(scope.WorkDir, ["switch", "--no-guess", name], LocalTimeout, ct), $"Switched to {name}.");
            }

            case NoeGitAction.CreateBranch:
            {
                var branches = await BranchesAsync(scope, ct);
                if (!NoeGitParsing.IsValidBranchName(request.Branch) || branches.Any(b => b.Name == request.Branch))
                    return NoeGitActionResult.Fail("invalid_branch", "Use a new, valid branch name.");
                if (request.BaseBranch is { } baseBranch && branches.All(b => b.Name != baseBranch))
                    return NoeGitActionResult.Fail("invalid_base", "Base must be an existing local branch.");
                string[] args = request.BaseBranch is { } start
                    ? ["switch", "--no-track", "-c", request.Branch!, start]
                    : ["switch", "-c", request.Branch!];
                return Outcome(await Git(scope.WorkDir, args, LocalTimeout, ct), $"Created and switched to {request.Branch}.");
            }

            case NoeGitAction.CreateWorktree:
                return await CreateWorktreeAsync(scope, request, status, ct);

            default:
                return NoeGitActionResult.Fail("unsupported", "Unsupported Git action.");
        }
    }

    private async Task<NoeGitActionResult> CreateWorktreeAsync(Scope scope, NoeGitActionRequest request, NoeGitStatus status, CancellationToken ct)
    {
        if (!NoeGitParsing.IsValidWorktreeName(request.WorktreeName))
            return NoeGitActionResult.Fail("invalid_worktree_name", "Use a lowercase worktree name (letters, digits, '.', '_' or '-').");
        var branch = request.Branch is { Length: > 0 } b ? b : $"noe/{request.WorktreeName}";
        // Branches are shared by every worktree of the repository, so list them from the main checkout.
        var branches = await BranchesAsync(scope with { WorkDir = scope.RepoRoot }, ct);
        if (!NoeGitParsing.IsValidBranchName(branch) || branches.Any(x => x.Name == branch))
            return NoeGitActionResult.Fail("invalid_branch", "Use a new, valid branch name for the worktree.");
        string start;
        if (request.BaseBranch is { } baseBranch)
        {
            if (branches.All(x => x.Name != baseBranch))
                return NoeGitActionResult.Fail("invalid_base", "Base must be an existing local branch.");
            start = baseBranch;
        }
        else if (branches.Any(x => x.Name == status.DefaultBranch))
            start = status.DefaultBranch;
        else if (status.HeadOid is { } head)
            start = head;
        else
            return NoeGitActionResult.Fail("invalid_base", "The repository has no commits to branch from.");

        var destination = Path.Combine(ManagedRoot, Slug(scope.ProjectId.Value), scope.Alias, request.WorktreeName!);
        if (Directory.Exists(destination) || File.Exists(destination))
            return NoeGitActionResult.Fail("worktree_exists", "A worktree with that name already exists.");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return NoeGitActionResult.Fail("worktree_root_unavailable", "The worktree folder can't be created on this host.");
        }

        var add = await Git(scope.RepoRoot, ["worktree", "add", "--quiet", "--no-track", "-b", branch, destination, start], LocalTimeout, ct);
        if (!add.Ok) return Outcome(add, "");
        return NoeGitActionResult.Success($"Created worktree {request.WorktreeName} on {branch}.", WorktreeId(destination));
    }

    private void Audit(ViewerContext viewer, ProjectId projectId, Scope scope, NoeGitActionRequest request, NoeGitActionResult result)
    {
        var action = $"git.{request.Action.ToString().ToLowerInvariant()}";
        var target = $"{projectId.Value}/{scope.Alias}{(request.Target.Worktree is { } wt ? "#" + wt : "")}";
        store.Write(db =>
        {
            db.Audit(viewer, action, target, store.Now, result.Ok ? "ok" : result.Code);
            return 0;
        });
    }

    private static NoeGitActionResult Outcome(NoeGitProcessResult result, string success) =>
        result.Ok ? NoeGitActionResult.Success(success) : NoeGitActionResult.Fail("git_failed", NoeGitCli.Summarize(result));

    private async Task<NoeGitStatus?> StatusAsync(Scope scope, CancellationToken ct)
    {
        var raw = await Git(scope.WorkDir, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], ReadTimeout, ct,
            readOnly: true);
        if (raw.ExitCode != 0) return null;
        var (header, changes, truncated) = NoeGitParsing.ParseStatus(raw.Stdout);
        truncated |= raw.Truncated;

        if (header.HeadOid is not null && changes.Count > 0)
        {
            var numstat = await Git(scope.WorkDir, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "-M", "HEAD"],
                ReadTimeout, ct, readOnly: true);
            if (numstat.ExitCode == 0)
            {
                var counts = NoeGitParsing.ParseNumstat(numstat.Stdout);
                for (int i = 0; i < changes.Count; i++)
                    if (counts.TryGetValue(changes[i].Path, out var c))
                        changes[i] = changes[i] with { Additions = c.Additions, Deletions = c.Deletions };
            }
        }

        var hasRemote = (await Git(scope.WorkDir, ["remote"], ReadTimeout, ct, readOnly: true)).Stdout.Trim().Length > 0;
        return new NoeGitStatus(scope.Alias, scope.WorktreeId, header.Branch, header.HeadOid, scope.DefaultBranch, header.Upstream,
            header.Ahead, header.Behind, hasRemote, changes, truncated);
    }

    private static async Task<IReadOnlyList<NoeGitBranch>> BranchesAsync(Scope scope, CancellationToken ct)
    {
        var raw = await Git(scope.WorkDir,
            ["for-each-ref", "--sort=-committerdate", "--count=300",
             "--format=%(refname:short)%00%(upstream:short)%00%(HEAD)%00%(worktreepath)", "refs/heads/"],
            ReadTimeout, ct, readOnly: true);
        if (raw.ExitCode != 0) return [];
        var branches = new List<NoeGitBranch>();
        foreach (var line in raw.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var f = line.Split('\0');
            if (f.Length < 4) continue;
            bool current = f[2] == "*";
            bool elsewhere = !current && f[3].Length > 0 && !SamePath(f[3], scope.WorkDir);
            branches.Add(new NoeGitBranch(f[0], f[1].Length > 0 ? f[1] : null, current,
                string.Equals(f[0], scope.DefaultBranch, StringComparison.Ordinal), elsewhere));
        }
        return branches;
    }

    private static async Task<bool> HasRemoteAsync(string workDir, string name, CancellationToken ct) =>
        (await Git(workDir, ["remote"], ReadTimeout, ct, readOnly: true)).Stdout
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Contains(name, StringComparer.Ordinal);

    private static async Task<List<NoeGitParsing.WorktreeEntry>> WorktreeEntriesAsync(string repoRoot, CancellationToken ct)
    {
        var raw = await Git(repoRoot, ["worktree", "list", "--porcelain", "-z"], ReadTimeout, ct, readOnly: true);
        return raw.ExitCode == 0 ? NoeGitParsing.ParseWorktrees(raw.Stdout) : [];
    }

    private sealed record Scope(ProjectId ProjectId, string Alias, string DefaultBranch, string RepoRoot, string WorkDir, string? WorktreeId);

    private async Task<Scope?> ResolveAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, CancellationToken ct)
    {
        if (!NoeGitPolicy.CanRead(viewer) || target.Repo is not { Length: > 0 } alias || alias == "drive") return null;
        var repo = Repositories(viewer, projectId).Find(r => r.Alias == alias);
        if (repo is null || await RepoRootAsync(repo, ct) is not { } root) return null;
        if (target.Worktree is null)
            return new Scope(projectId, alias, repo.DefaultBranch, root, root, null);

        var entry = (await WorktreeEntriesAsync(root, ct))
            .FirstOrDefault(e => !e.Bare && !e.Prunable && WorktreeId(e.Path) == target.Worktree);
        if (entry is null || Root(entry.Path) is not { } workDir) return null;
        return new Scope(projectId, alias, repo.DefaultBranch, root, workDir, SamePath(workDir, root) ? null : target.Worktree);
    }

    /// <summary>The attached checkout, only when it is itself a repository top level (never a parent repository).</summary>
    private static async Task<string?> RepoRootAsync(ProjectRepoSummary repo, CancellationToken ct)
    {
        if (Root(repo.LocalPath) is not { } root) return null;
        try
        {
            var top = await Git(root, ["rev-parse", "--show-toplevel"], ReadTimeout, ct, readOnly: true);
            return top.ExitCode == 0 && SamePath(top.Stdout.Trim(), root) ? root : null;
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            return null;
        }
    }

    private List<ProjectRepoSummary> Repositories(ViewerContext viewer, ProjectId projectId) =>
        store.Write(db => repos.List(db, viewer.WorkspaceId, projectId));

    private static Task<NoeGitProcessResult> Git(string workDir, IReadOnlyList<string> args, TimeSpan timeout, CancellationToken ct,
        bool readOnly = false) => NoeGitCli.RunAsync(workDir, args, timeout, ct, readOnly);

    private static string? Root(string path)
    {
        if (!Path.IsPathFullyQualified(path)) return null;
        var root = new DirectoryInfo(Path.GetFullPath(path));
        for (var dir = root; dir is not null; dir = dir.Parent)
            if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
        return Path.TrimEndingDirectorySeparator(root.FullName);
    }

    private static string Normalize(string path) => Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));

    private static bool SamePath(string a, string b) =>
        string.Equals(Normalize(a), Normalize(b), OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    public static string WorktreeId(string path) =>
        "wt-" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Normalize(path))))[..16];

    private static string Slug(string value)
    {
        var chars = value.Select(static c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-' ? c : '-').ToArray();
        var slug = new string(chars).Trim('.', '-');
        return slug.Length == 0 ? "project" : slug.Length > 64 ? slug[..64] : slug;
    }

    /// <summary>Reads a changed working-tree file, refusing links and anything outside the checkout.</summary>
    private static byte[]? ReadWorkingFile(string root, string relative)
    {
        if (relative.Length == 0 || relative.Contains('\\') || relative.Split('/').Any(static p => p is "" or "." or ".." ||
                p.Equals(".git", StringComparison.OrdinalIgnoreCase)))
            return null;
        try
        {
            var file = Path.GetFullPath(relative, root);
            if (!file.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal)) return null;
            var current = new DirectoryInfo(root);
            foreach (var segment in relative.Split('/')[..^1])
            {
                current = new DirectoryInfo(Path.Combine(current.FullName, segment));
                if (!current.Exists || current.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
            }
            var leaf = new FileInfo(file);
            if (!leaf.Exists || leaf.LinkTarget is not null || leaf.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
            if (leaf.Length > MaxFileBytes) return new byte[MaxFileBytes + 1];
            return File.ReadAllBytes(file);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return null;
        }
    }

    private static (string Text, bool Binary, bool TooLarge) Text(string text, bool truncated)
    {
        if (truncated || text.Length > MaxFileBytes) return (string.Empty, false, true);
        if (text.Contains('\0')) return (string.Empty, true, false);
        return (text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text, false, false);
    }

    private static string SyntheticAddPatch(string path, string content)
    {
        var lines = content.Length == 0 ? [] : content.TrimEnd('\n').Split('\n');
        var builder = new StringBuilder()
            .Append("diff --git a/").Append(path).Append(" b/").Append(path).Append('\n')
            .Append("new file\n--- /dev/null\n+++ b/").Append(path).Append('\n');
        if (lines.Length > 0)
        {
            builder.Append("@@ -0,0 +1,").Append(lines.Length).Append(" @@\n");
            foreach (var line in lines) builder.Append('+').Append(line).Append('\n');
        }
        return builder.ToString();
    }
}
