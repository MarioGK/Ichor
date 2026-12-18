using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.Git.Worktrees;

/// <summary>Serializes clone and fetch operations on shared bare clones through <see cref="CloneLockRegistry"/>.</summary>
public sealed class GitCloneCoordinator(GitProcessRunner runner, CloneLockRegistry locks)
{
    private static readonly TimeSpan NetworkTimeout = TimeSpan.FromMinutes(30);

    /// <summary>The cross-process lock file for a clone: a sibling named <c>&lt;clone&gt;.noe-lock</c>.</summary>
    public static string LockFileFor(string canonicalClonePath) => canonicalClonePath + ".noe-lock";

    /// <summary>Clones <paramref name="remote"/> as a bare repository unless the clone already exists.</summary>
    /// <returns>True when this call performed the clone.</returns>
    public async Task<bool> EnsureBareCloneAsync(string remote, string clonePath,
        CancellationToken cancellationToken = default)
    {
        GitArgGuard.RejectLeadingDash(remote, nameof(remote));
        var path = WorktreePath.Canonicalize(clonePath);
        await using var held = await locks.AcquireAsync(path, LockFileFor(path), cancellationToken);
        if (await IsBareRepositoryAsync(path, cancellationToken))
            return false;
        if (Directory.Exists(path) && Directory.EnumerateFileSystemEntries(path).Any())
            throw new IOException($"'{path}' exists and is not a bare Git repository.");

        var parent = Path.GetDirectoryName(path) ?? throw new IOException("A clone needs a parent directory.");
        Directory.CreateDirectory(parent);
        var clone = await runner.RunAsync(parent, ["clone", "--bare", "--quiet", "--", remote, path],
            timeout: NetworkTimeout, cancellationToken: cancellationToken);
        clone.RequireOutput();
        // A bare clone maps no remote-tracking refs. Add them so fetch --prune keeps worktree bases current.
        var config = await runner.RunAsync(path, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
            cancellationToken: cancellationToken);
        config.RequireOutput();
        return true;
    }

    /// <summary>Runs <c>git fetch --prune</c> on a shared clone while holding its clone lock.</summary>
    public async Task FetchPruneAsync(string clonePath, string remoteName = "origin",
        CancellationToken cancellationToken = default)
    {
        GitArgGuard.RejectLeadingDash(remoteName, nameof(remoteName));
        if (remoteName.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            throw new ArgumentException("Invalid remote name.", nameof(remoteName));
        var path = WorktreePath.Canonicalize(clonePath);
        await using var held = await locks.AcquireAsync(path, LockFileFor(path), cancellationToken);
        var fetch = await runner.RunAsync(path, ["fetch", "--prune", "--quiet", "--end-of-options", remoteName],
            timeout: NetworkTimeout, cancellationToken: cancellationToken);
        fetch.RequireOutput();
    }

    private async Task<bool> IsBareRepositoryAsync(string path, CancellationToken cancellationToken)
    {
        if (!Directory.Exists(path))
            return false;
        // Compare the Git directory with the path so a parent repository does not count.
        var result = await runner.RunAsync(path, ["rev-parse", "--absolute-git-dir", "--is-bare-repository"],
            cancellationToken: cancellationToken);
        if (result.ExitCode != 0)
            return false;
        var lines = result.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return lines.Length == 2 && lines[1] == "true" &&
            WorktreePath.Canonicalize(lines[0]) == path;
    }
}
