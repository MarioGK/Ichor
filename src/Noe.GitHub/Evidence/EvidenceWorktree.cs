using Noe.Git.Evidence;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Verification;
using Noe.Policy.Parsing;
using Noe.Primitives;

namespace Noe.GitHub.Evidence;

/// <summary>One private checkout and home per attempt. No check ever runs in the repository supplied by the host.</summary>
public sealed class EvidenceWorktree(GitWorktreeManager worktrees, GitEvidenceSnapshotter snapshots,
    GitProcessRunner git, CloneLockRegistry locks, EnvironmentDigestBuilder environment, IEvidenceProcessExecutor executor)
{
    // The snapshotter returns an object ID (SHA-1 or SHA-256). Use the same projection when opening the round.
    public static Sha256Digest TreeDigest(string treeObjectId) => Sha256Digest.Compute(treeObjectId);

    internal async Task RunAsync(string repository, VerificationRound round, CheckDefinition check,
        TimeSpan timeout, EvidenceAttempt attempt, CancellationToken ct)
    {
        var head = round.Snapshot.HeadSha.Value;
        var expectedTree = await snapshots.ResolveCommitTreeAsync(repository, head, ct);
        if (TreeDigest(expectedTree) != round.TreeDigest)
            throw new InvalidDataException("Round tree does not match the requested commit.");

        var temp = Directory.CreateTempSubdirectory("noe-evidence-");
        var root = WorktreePath.Canonicalize(temp.FullName);
        var path = Path.Combine(root, "check");
        var gitFile = Path.Combine(path, ".git");
        try
        {
            var worktree = await worktrees.AddAsync(repository, path, head, cancellationToken: ct);
            if (!worktree.IsDetached || worktree.HeadSha != head)
                throw new InvalidDataException("Expected a detached checkout of the requested commit.");

            var gitPointer = await File.ReadAllBytesAsync(gitFile, ct);
            var variables = environment.CreateEnvironment(round.Snapshot.ProjectId, check,
                temp.CreateSubdirectory("home").FullName);
            attempt.Environment = environment.Compute(variables.Keys);
            attempt.Dependencies = await LockfilesAsync(path, ct);
            var before = await snapshots.CaptureAsync(path, ct);
            if (!before.IsLinkedWorktree || before.HeadSha != head || before.TreeSha != expectedTree)
                throw new InvalidDataException("Checkout is not a clean linked worktree at the requested commit.");

            attempt.Before = TreeDigest(before.TreeSha);
            try
            {
                attempt.Process = await executor.ExecuteAsync(new(path, check.Command, variables, timeout), ct);
                attempt.Fault = EvidenceFaultClassifier.Classify(attempt.Process);
            }
            catch (Exception error)
            {
                attempt.Fault = EvidenceFaultClassifier.Classify(error);
            }
            finally
            {
                // Cancellation stops the check, never the independent mutation audit or cleanup.
                SymlinkGuard.EnsureNoEscapingSymlinks(root, gitFile);
                if (!File.Exists(gitFile) || new FileInfo(gitFile).Length != gitPointer.Length ||
                    !File.ReadAllBytes(gitFile).AsSpan().SequenceEqual(gitPointer))
                    throw new InvalidDataException("Check changed the linked worktree's Git pointer.");
                var after = await snapshots.CaptureAsync(path, CancellationToken.None);
                attempt.After = TreeDigest(after.TreeSha);
                var registration = (await worktrees.ListAsync(repository)).Single(w => w.Path == path);
                if (after.HeadSha != head || !after.IsLinkedWorktree || !registration.IsDetached || registration.IsLocked)
                {
                    // C05 derives TreeMutated and Passed solely from the two digests and exit code.
                    // An empty commit moves HEAD even though write-tree returns the original object.
                    attempt.After = Sha256Digest.Compute($"moved:{after.HeadSha}:{after.TreeSha}");
                }
                if (attempt.After != attempt.Before)
                    attempt.Fault = FaultKind.Check;
            }
        }
        finally
        {
            // Remove the private directory first. In particular, do not run Git status inside a
            // checkout whose .git pointer the child may have removed or redirected.
            try
            {
                if (Directory.Exists(temp.FullName)) temp.Delete(recursive: true);
            }
            finally
            {
                await UnregisterAsync(repository, root, path);
            }
        }
    }

    private async Task UnregisterAsync(string repository, string root, string path)
    {
        // AddAsync may have registered the checkout even if its final list was cancelled.
        // Target only this private path under the same clone lock as D12. A global prune can
        // race another check's cleanup. Double force also removes a lock left by a check.
        await using var held = await locks.AcquireAsync(await worktrees.GetCommonDirectoryAsync(repository));
        SymlinkGuard.EnsureNoEscapingSymlinks(root, path);
        if (!(await worktrees.ListAsync(repository)).Any(w => !w.IsMain && !w.IsBare && w.Path == path)) return;
        var removed = await git.RunAsync(repository, ["worktree", "remove", "--force", "--force", "--", path]);
        if (removed.ExitCode != 0)
            throw new InvalidOperationException("Could not unregister the private evidence worktree.");
    }

    private async Task<Sha256Digest> LockfilesAsync(string path, CancellationToken ct)
    {
        // Hash Git's ordered NUL-separated (mode, blob ID, stage, path) records, without following links.
        var result = await git.RunAsync(path, ["--no-replace-objects", "ls-files", "--stage", "-z", "--",
            ":(glob)**/*.lock", ":(glob)**/*.lock.json", ":(glob)**/package-lock.json", ":(glob)**/pnpm-lock.yaml",
            ":(glob)**/go.sum", ":(glob)**/bun.lockb", ":(glob)**/npm-shrinkwrap.json"], cancellationToken: ct);
        if (result.ExitCode != 0 || result.StdoutTruncated)
            throw new InvalidDataException("Cannot determine dependency inputs.");
        return Sha256Digest.Compute(result.Stdout);
    }
}

internal sealed class EvidenceAttempt
{
    private static readonly Sha256Digest Unavailable = Sha256Digest.Compute("noe:evidence:unavailable");
    public Sha256Digest Environment { get; set; } = Unavailable;
    public Sha256Digest Dependencies { get; set; } = Unavailable;
    public Sha256Digest Before { get; set; } = Unavailable;
    public Sha256Digest After { get; set; } = Unavailable;
    public EvidenceProcessResult Process { get; set; } = new(-1);
    public FaultKind? Fault { get; set; }
}
