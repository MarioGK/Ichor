using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.Git.Evidence;

public sealed record GitCheckedRevision(string? HeadSha, string TreeSha, bool IsLinkedWorktree, DateTimeOffset CapturedAt);

public sealed record GitMutationResult<T>(GitCheckedRevision Before, GitCheckedRevision After, T Result)
{
    public bool TreeChanged => Before.TreeSha != After.TreeSha;
}

public sealed class GitEvidenceSnapshotter(GitProcessRunner runner)
{
    public async Task<GitCheckedRevision> CaptureAsync(string repo, CancellationToken cancellationToken = default)
    {
        using var workspace = new PrivateGitWorkspace();
        var linked = await workspace.PrepareAsync(runner, repo, copyIndex: true, cancellationToken);
        var head = await workspace.RunAsync(runner, repo, ["rev-parse", "--verify", "--quiet", "HEAD"], cancellationToken);
        string? headSha = head.ExitCode == 1 ? null : head.RequireOutput().Trim();
        if (headSha != null)
            GitArgGuard.RequireObjectId(headSha, nameof(headSha));

        var add = await workspace.RunAsync(runner, repo, ["add", "--all", "--", ":/"], cancellationToken);
        add.RequireOutput();
        var tree = await workspace.RunAsync(runner, repo, ["write-tree"], cancellationToken);
        var treeSha = tree.RequireOutput().Trim();
        GitArgGuard.RequireObjectId(treeSha, nameof(treeSha));
        return new(headSha, treeSha, linked, DateTimeOffset.UtcNow);
    }

    public async Task<GitMutationResult<T>> RunWithMutationGuardAsync<T>(string repo,
        Func<CancellationToken, Task<T>> check, CancellationToken cancellationToken = default)
    {
        var before = await CaptureAsync(repo, cancellationToken);
        var result = await check(cancellationToken);
        var after = await CaptureAsync(repo, cancellationToken);
        return new(before, after, result);
    }

    public async Task<string> ResolveCommitTreeAsync(string repo, string commitSha,
        CancellationToken cancellationToken = default)
    {
        GitArgGuard.RequireObjectId(commitSha, nameof(commitSha));
        var result = await runner.RunAsync(repo, ["--no-replace-objects", "rev-parse", "--verify",
            "--end-of-options", commitSha + "^{commit}^{tree}"],
            new Dictionary<string, string?> { ["GIT_NO_LAZY_FETCH"] = "1" }, cancellationToken: cancellationToken);
        return result.RequireOutput().Trim();
    }
}
