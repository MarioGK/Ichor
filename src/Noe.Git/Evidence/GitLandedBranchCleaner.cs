using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.Git.Evidence;

public sealed class GitLandedBranchCleaner(GitProcessRunner runner)
{
    public async Task<bool> IsLandedInTargetAsync(string repo, string targetRef, string branchTip,
        CancellationToken cancellationToken = default)
    {
        GitArgGuard.RejectLeadingDash(targetRef, nameof(targetRef));
        GitArgGuard.RequireObjectId(branchTip, nameof(branchTip));
        using var workspace = new PrivateGitWorkspace();
        await workspace.PrepareAsync(runner, repo, copyIndex: false, cancellationToken);
        // Pin the target so a concurrent fetch cannot change which tree we compare against.
        var target = await workspace.RunAsync(runner, repo, ["rev-parse", "--verify", "--end-of-options",
            targetRef + "^{commit}"], cancellationToken);
        var commit = target.RequireOutput().Trim();
        var tree = await workspace.RunAsync(runner, repo, ["rev-parse", "--verify", "--end-of-options",
            commit + "^{tree}"], cancellationToken);
        var merged = await workspace.RunAsync(runner, repo, ["merge-tree", "--write-tree", commit, branchTip], cancellationToken);
        return merged.ExitCode == 0 && merged.RequireOutput().Trim() == tree.RequireOutput().Trim();
    }

    public async Task<bool> DeleteIfTipMatchesAsync(string repo, string fullRef, string expectedTip,
        CancellationToken cancellationToken = default)
    {
        GitArgGuard.RejectLeadingDash(fullRef, nameof(fullRef));
        GitArgGuard.RequireObjectId(expectedTip, nameof(expectedTip));
        if (!fullRef.StartsWith("refs/heads/", StringComparison.Ordinal))
            throw new ArgumentException("Expected a fully qualified local branch.", nameof(fullRef));

        // Do not follow a symbolic branch to a different ref.
        var result = await runner.RunAsync(repo, ["update-ref", "--no-deref", "-d", fullRef, expectedTip],
            cancellationToken: cancellationToken);
        return result.ExitCode == 0;
    }
}
