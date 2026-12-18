using Noe.Git.Guards;
using Noe.Primitives;

namespace Noe.Git.Worktrees;

public sealed record TaskRepoSpec(string RepoSlug, string Repository, string Revision, string? BranchName = null);

public sealed record TaskRepoWorktree(string RepoSlug, string Repository, string WorktreePath, GitWorktreeInfo Worktree);

public sealed record TaskFolder(string TaskId, string Path, IReadOnlyList<TaskRepoWorktree> Repositories);

/// <summary>
/// Lays out multi-repository task folders as <c>&lt;root&gt;/tasks/&lt;taskId&gt;/&lt;repoSlug&gt;</c>, one linked
/// worktree per repository, and creates or removes them together.
/// </summary>
public sealed class MultiRepoTaskFolders
{
    public const string TasksDirectoryName = "tasks";

    private readonly GitWorktreeManager _worktrees;
    private readonly WorktreePathReserver _reserver;

    public MultiRepoTaskFolders(GitWorktreeManager worktrees, WorktreePathReserver reserver)
    {
        _worktrees = worktrees;
        _reserver = reserver;
    }

    public MultiRepoTaskFolders(GitWorktreeManager worktrees, string root)
        : this(worktrees, new WorktreePathReserver(root))
    {
    }

    public string Root => _reserver.Root;

    public string GetTaskPath(string taskId) =>
        Path.Combine(Root, TasksDirectoryName, WorktreePath.RequireSegment(taskId, nameof(taskId)));

    public string GetRepoPath(string taskId, string repoSlug) =>
        Path.Combine(GetTaskPath(taskId), WorktreePath.RequireSegment(repoSlug, nameof(repoSlug)));

    /// <summary>
    /// Creates one worktree per repository in ordinal slug order. If any worktree fails, the ones already
    /// created are removed again and the exception is rethrown.
    /// </summary>
    public async Task<TaskFolder> CreateAsync(string taskId, IReadOnlyList<TaskRepoSpec> repositories,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(repositories);
        var taskPath = GetTaskPath(taskId);
        if (repositories.Count == 0)
            throw new ArgumentException("A task folder needs at least one repository.", nameof(repositories));
        var ordered = repositories.OrderBy(r => r.RepoSlug, StringComparer.Ordinal).ToArray();
        for (var i = 0; i < ordered.Length; i++)
        {
            WorktreePath.RequireSegment(ordered[i].RepoSlug, nameof(repositories));
            if (i > 0 && ordered[i].RepoSlug == ordered[i - 1].RepoSlug)
                throw new ArgumentException($"Duplicate repository slug '{ordered[i].RepoSlug}'.", nameof(repositories));
        }

        var created = new List<TaskRepoWorktree>();
        try
        {
            foreach (var spec in ordered)
            {
                cancellationToken.ThrowIfCancellationRequested();
                using var reservation = _reserver.Reserve(Path.Combine(TasksDirectoryName, taskId, spec.RepoSlug));
                var info = await _worktrees.AddAsync(spec.Repository, reservation, spec.Revision, spec.BranchName,
                    cancellationToken);
                created.Add(new(spec.RepoSlug, spec.Repository, info.Path, info));
            }
        }
        catch
        {
            for (var i = created.Count - 1; i >= 0; i--)
            {
                try
                {
                    await _worktrees.RemoveAsync(created[i].Repository, created[i].WorktreePath, force: true,
                        cancellationToken: CancellationToken.None);
                }
                catch (Exception e) when (e is IOException or InvalidOperationException)
                {
                    // Keep the original failure. A stale worktree is pruned by the next cleanup.
                }
            }
            DeleteIfEmpty(taskPath);
            throw;
        }
        return new(taskId, taskPath, created);
    }

    /// <summary>
    /// Removes every worktree in the task folder and then the folder. All worktrees are checked first, so a
    /// dirty one stops the cleanup before anything is removed unless <paramref name="force"/> is true.
    /// Entries that are not worktrees are deleted only with <paramref name="force"/>.
    /// </summary>
    /// <returns>The paths of the worktrees that were removed.</returns>
    public async Task<IReadOnlyList<string>> CleanupAsync(string taskId, bool force = false,
        CancellationToken cancellationToken = default)
    {
        var taskPath = GetTaskPath(taskId);
        SymlinkGuard.EnsureNoEscapingSymlinks(Root, taskPath);
        if (!Directory.Exists(taskPath))
            return [];

        var worktrees = new List<(string Path, string Repository)>();
        var strays = new List<string>();
        foreach (var entry in Directory.EnumerateFileSystemEntries(taskPath).Order(StringComparer.Ordinal))
        {
            SymlinkGuard.EnsureNoEscapingSymlinks(Root, entry);
            if (Directory.Exists(entry) && File.Exists(Path.Combine(entry, ".git")))
                worktrees.Add((entry, await _worktrees.GetRepositoryRootAsync(entry, cancellationToken)));
            else
                strays.Add(entry);
        }

        if (!force)
        {
            if (strays.Count > 0)
                throw new IOException($"The task folder '{taskPath}' holds entries that are not worktrees: " +
                    string.Join(", ", strays.Select(Path.GetFileName)));
            foreach (var (path, _) in worktrees)
            {
                var dirty = await _worktrees.GetDirtyStateAsync(path, cancellationToken);
                if (dirty.IsDirty)
                    throw new WorktreeDirtyException(path, dirty);
            }
        }

        var removed = new List<string>();
        foreach (var (path, repository) in worktrees)
        {
            await _worktrees.RemoveAsync(repository, path, force, cancellationToken: cancellationToken);
            removed.Add(path);
        }
        foreach (var stray in strays)
        {
            if (Directory.Exists(stray))
                Directory.Delete(stray, recursive: true);
            else
                File.Delete(stray);
        }
        DeleteIfEmpty(taskPath);
        return removed;
    }

    /// <summary>Acquires one combined lease over every worktree of the task folder, in deterministic order.</summary>
    public Task<WorktreeLeaseGroup> AcquireCombinedLeaseAsync(WorktreeMutationLeaseManager leases, TaskFolder folder,
        ThreadId threadId, long ownerEpoch, string reason, LeaseMode mode = LeaseMode.Write, RunId? runId = null,
        TimeSpan? ttl = null, TimeSpan? waitTimeout = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(leases);
        ArgumentNullException.ThrowIfNull(folder);
        var requests = folder.Repositories.Select(r => new WorktreeLeaseRequest(r.WorktreePath, threadId, ownerEpoch, reason)
        {
            Mode = mode,
            RunId = runId,
            Ttl = ttl ?? TimeSpan.FromMinutes(5)
        });
        return leases.AcquireAllAsync(requests, waitTimeout, cancellationToken);
    }

    private static void DeleteIfEmpty(string path)
    {
        if (Directory.Exists(path) && !Directory.EnumerateFileSystemEntries(path).Any())
            Directory.Delete(path);
    }
}
