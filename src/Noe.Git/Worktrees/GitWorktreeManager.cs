using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.Git.Worktrees;

public sealed record GitWorktreeInfo(
    string Path,
    string? HeadSha,
    string? Branch,
    bool IsMain,
    bool IsBare,
    bool IsDetached,
    bool IsLocked,
    string? LockReason,
    bool IsPrunable,
    string? PrunableReason);

public sealed record WorktreeDirtyState(IReadOnlyList<string> TrackedChanges, IReadOnlyList<string> UntrackedPaths)
{
    public bool HasTrackedChanges => TrackedChanges.Count > 0;
    public bool HasUntracked => UntrackedPaths.Count > 0;
    public bool IsDirty => HasTrackedChanges || HasUntracked;
}

public sealed class WorktreeDirtyException(string worktreePath, WorktreeDirtyState state)
    : InvalidOperationException($"The worktree '{worktreePath}' has {state.TrackedChanges.Count} tracked change(s) and " +
        $"{state.UntrackedPaths.Count} untracked path(s). Pass force: true to discard them.")
{
    public string WorktreePath { get; } = worktreePath;
    public WorktreeDirtyState State { get; } = state;
}

/// <summary>
/// Creates, lists and removes linked worktrees. Revisions are resolved to a commit before use, operands that
/// start with a dash are refused, and every argument goes through <see cref="System.Diagnostics.ProcessStartInfo.ArgumentList"/>.
/// Metadata changes on one repository are serialized through <see cref="CloneLockRegistry"/>.
/// </summary>
public sealed class GitWorktreeManager(GitProcessRunner runner, CloneLockRegistry? locks = null,
    WorktreeMutationLeaseManager? leases = null)
{
    private readonly CloneLockRegistry _locks = locks ?? new CloneLockRegistry();

    /// <summary>Adds a linked worktree at a reserved path.</summary>
    /// <param name="branchName">Create this branch at the revision; when null the worktree is detached.</param>
    public async Task<GitWorktreeInfo> AddAsync(string repository, WorktreePathReservation reservation, string revision,
        string? branchName = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(reservation);
        reservation.EnsureContained();
        return await AddCoreAsync(repository, reservation.Path, revision, branchName, cancellationToken);
    }

    /// <summary>Adds a linked worktree at an absolute path that is missing or an empty directory.</summary>
    public Task<GitWorktreeInfo> AddAsync(string repository, string worktreePath, string revision,
        string? branchName = null, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreePath);
        if (!Path.IsPathFullyQualified(worktreePath))
            throw new ArgumentException("Expected an absolute worktree path.", nameof(worktreePath));
        return AddCoreAsync(repository, WorktreePath.Canonicalize(worktreePath), revision, branchName, cancellationToken);
    }

    private async Task<GitWorktreeInfo> AddCoreAsync(string repository, string path, string revision,
        string? branchName, CancellationToken cancellationToken)
    {
        GitArgGuard.RejectLeadingDash(revision, nameof(revision));
        if (branchName != null)
            await RequireBranchNameAsync(repository, branchName, cancellationToken);
        if (Directory.Exists(path) && Directory.EnumerateFileSystemEntries(path).Any())
            throw new IOException($"The worktree path '{path}' is not empty.");
        if (File.Exists(path))
            throw new IOException($"The worktree path '{path}' is a file.");

        var commonDir = await GetCommonDirectoryAsync(repository, cancellationToken);
        await using var held = await _locks.AcquireAsync(commonDir, cancellationToken: cancellationToken);
        // Pin the revision so a concurrent fetch cannot change what is checked out.
        var commit = await ResolveCommitAsync(repository, revision, cancellationToken);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        string[] mode = branchName == null ? ["--detach"] : ["-b", branchName];
        var add = await runner.RunAsync(repository, ["-c", "core.hooksPath=" + EmptyHooksPath,
            "worktree", "add", "--quiet", .. mode, "--", path, commit], cancellationToken: cancellationToken);
        add.RequireOutput();

        var worktrees = await ListAsync(repository, cancellationToken);
        return worktrees.FirstOrDefault(w => w.Path == path)
            ?? throw new InvalidOperationException($"Git did not register the worktree '{path}'.");
    }

    /// <summary>Lists the repository's worktrees from <c>git worktree list --porcelain -z</c>; the main worktree is first.</summary>
    public async Task<IReadOnlyList<GitWorktreeInfo>> ListAsync(string repository,
        CancellationToken cancellationToken = default)
    {
        var result = await runner.RunAsync(repository, ["worktree", "list", "--porcelain", "-z"],
            cancellationToken: cancellationToken);
        return ParsePorcelain(result.RequireOutput());
    }

    public static IReadOnlyList<GitWorktreeInfo> ParsePorcelain(string output)
    {
        ArgumentNullException.ThrowIfNull(output);
        var worktrees = new List<GitWorktreeInfo>();
        GitWorktreeInfo? current = null;
        // With -z each attribute ends in NUL, and an empty attribute ends a record.
        foreach (var field in output.Split('\0'))
        {
            if (field.Length == 0)
            {
                if (current != null)
                    worktrees.Add(current);
                current = null;
                continue;
            }

            var space = field.IndexOf(' ');
            var name = space < 0 ? field : field[..space];
            var value = space < 0 ? null : field[(space + 1)..];
            if (name == "worktree")
            {
                if (current != null)
                    worktrees.Add(current);
                var path = value ?? throw new InvalidDataException("A worktree record has no path.");
                current = new(Canonical(path), null, null, worktrees.Count == 0, false, false, false, null, false, null);
                continue;
            }
            if (current == null)
                throw new InvalidDataException($"Unexpected worktree attribute '{name}'.");
            current = name switch
            {
                "HEAD" => current with { HeadSha = value },
                "branch" => current with { Branch = value },
                "bare" => current with { IsBare = true },
                "detached" => current with { IsDetached = true },
                "locked" => current with { IsLocked = true, LockReason = value },
                "prunable" => current with { IsPrunable = true, PrunableReason = value },
                _ => current
            };
        }
        if (current != null)
            worktrees.Add(current);
        return worktrees;
    }

    /// <summary>Reports tracked changes and untracked (not ignored) files, without taking optional locks.</summary>
    public async Task<WorktreeDirtyState> GetDirtyStateAsync(string worktreePath,
        CancellationToken cancellationToken = default)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        var status = await runner.RunAsync(path, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status",
            "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
            cancellationToken: cancellationToken);
        var entries = status.RequireOutput().Split('\0');
        var tracked = new List<string>();
        var untracked = new List<string>();
        for (var i = 0; i < entries.Length; i++)
        {
            var entry = entries[i];
            if (entry.Length < 2)
                continue;
            switch (entry[0])
            {
                case '1':
                    tracked.Add(entry.Split(' ', 9)[^1]);
                    break;
                case '2':
                    tracked.Add(entry.Split(' ', 10)[^1]);
                    i++; // The original path follows as its own entry.
                    break;
                case 'u':
                    tracked.Add(entry.Split(' ', 11)[^1]);
                    break;
                case '?':
                    untracked.Add(entry[2..]);
                    break;
            }
        }
        return new(tracked, untracked);
    }

    /// <summary>
    /// Removes a linked worktree and prunes stale metadata. A dirty worktree is refused unless
    /// <paramref name="force"/> is true. When a lease manager is configured, a worktree leased by anyone
    /// other than <paramref name="lease"/> is refused as well.
    /// </summary>
    public async Task RemoveAsync(string repository, string worktreePath, bool force = false,
        WorktreeMutationLease? lease = null, CancellationToken cancellationToken = default)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        var commonDir = await GetCommonDirectoryAsync(repository, cancellationToken);
        await using var held = await _locks.AcquireAsync(commonDir, cancellationToken: cancellationToken);
        var worktree = (await ListAsync(repository, cancellationToken)).FirstOrDefault(w => w.Path == path)
            ?? throw new InvalidOperationException($"'{path}' is not a worktree of '{repository}'.");
        if (worktree.IsMain || worktree.IsBare)
            throw new InvalidOperationException("The main worktree cannot be removed.");
        if (worktree.IsLocked)
            throw new InvalidOperationException($"The worktree '{path}' is locked: {worktree.LockReason}");

        if (leases != null)
        {
            var active = await leases.GetActiveLeasesAsync(path, cancellationToken);
            if (active.Any(l => lease == null || l.LeaseId != lease.LeaseId))
                throw new WorktreeLeaseException(WorktreeLeaseFailure.Conflict,
                    $"The worktree '{path}' is leased by another holder.");
            if (lease != null)
                await leases.RequireValidLeaseAsync(lease, path, LeaseMode.Write, cancellationToken);
        }

        if (Directory.Exists(path))
        {
            var dirty = await GetDirtyStateAsync(path, cancellationToken);
            if (dirty.IsDirty && !force)
                throw new WorktreeDirtyException(path, dirty);
            string[] forceArg = force ? ["--force"] : [];
            var remove = await runner.RunAsync(repository, ["worktree", "remove", .. forceArg, "--", path],
                cancellationToken: cancellationToken);
            remove.RequireOutput();
        }
        await PruneCoreAsync(repository, cancellationToken);
    }

    /// <summary>Prunes metadata of worktrees whose directories are gone.</summary>
    public async Task PruneAsync(string repository, CancellationToken cancellationToken = default)
    {
        var commonDir = await GetCommonDirectoryAsync(repository, cancellationToken);
        await using var held = await _locks.AcquireAsync(commonDir, cancellationToken: cancellationToken);
        await PruneCoreAsync(repository, cancellationToken);
    }

    /// <summary>The canonical shared Git directory of a repository or any of its worktrees.</summary>
    public async Task<string> GetCommonDirectoryAsync(string repository, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(repository);
        var result = await runner.RunAsync(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            cancellationToken: cancellationToken);
        var line = result.RequireOutput().TrimEnd('\r', '\n');
        if (!Path.IsPathFullyQualified(line))
            throw new InvalidDataException("Git returned a relative common directory.");
        return WorktreePath.Canonicalize(line);
    }

    /// <summary>The directory Git commands for this repository can run in: the main worktree, or the bare repository.</summary>
    public async Task<string> GetRepositoryRootAsync(string repository, CancellationToken cancellationToken = default)
    {
        var commonDir = await GetCommonDirectoryAsync(repository, cancellationToken);
        var bare = await runner.RunAsync(commonDir, ["rev-parse", "--is-bare-repository"], cancellationToken: cancellationToken);
        if (bare.RequireOutput().Trim() == "true")
            return commonDir;
        return Path.GetFileName(commonDir) == ".git" ? Path.GetDirectoryName(commonDir)! : commonDir;
    }

    private async Task PruneCoreAsync(string repository, CancellationToken cancellationToken)
    {
        var prune = await runner.RunAsync(repository, ["worktree", "prune"], cancellationToken: cancellationToken);
        prune.RequireOutput();
    }

    private async Task<string> ResolveCommitAsync(string repository, string revision, CancellationToken cancellationToken)
    {
        var result = await runner.RunAsync(repository, ["rev-parse", "--verify", "--quiet", "--end-of-options",
            revision + "^{commit}"], cancellationToken: cancellationToken);
        if (result.ExitCode != 0)
            throw new ArgumentException($"'{revision}' does not name a commit.", nameof(revision));
        var commit = result.RequireOutput().Trim();
        GitArgGuard.RequireObjectId(commit, nameof(revision));
        return commit;
    }

    private async Task RequireBranchNameAsync(string repository, string branchName, CancellationToken cancellationToken)
    {
        GitArgGuard.RejectLeadingDash(branchName, nameof(branchName));
        var check = await runner.RunAsync(repository, ["check-ref-format", "refs/heads/" + branchName],
            cancellationToken: cancellationToken);
        if (check.ExitCode != 0)
            throw new ArgumentException($"'{branchName}' is not a valid branch name.", nameof(branchName));
    }

    private static string Canonical(string path) =>
        Path.IsPathFullyQualified(path) ? WorktreePath.Canonicalize(path) : path;

    // A path that cannot hold hooks, so worktree add runs no post-checkout hook from the repository.
    private static string EmptyHooksPath => OperatingSystem.IsWindows() ? "NUL" : "/dev/null";
}
