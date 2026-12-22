using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.Git.Evidence;

public sealed record GitCheckedRevision(string? HeadSha, string TreeSha, bool IsLinkedWorktree, DateTimeOffset CapturedAt);

public sealed record GitMutationResult<T>(GitCheckedRevision Before, GitCheckedRevision After, T Result)
{
    public bool TreeChanged => Before.TreeSha != After.TreeSha;
}

public sealed class GitEvidenceSnapshotter(GitProcessRunner runner, TimeProvider? timeProvider = null)
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private static readonly Dictionary<string, string?> ReadOnlyEnvironment = new()
    {
        ["GIT_NO_REPLACE_OBJECTS"] = "1",
        ["GIT_NO_LAZY_FETCH"] = "1",
        ["GIT_OPTIONAL_LOCKS"] = "0"
    };

    private static readonly string[] CleanStatusArgs =
    [
        "-c", "core.fsmonitor=false",
        "-c", "core.splitIndex=false",
        "status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--untracked-files=normal",
        "--ignore-submodules=none", "--no-renames"
    ];

    private static readonly string[] CleanRevParseArgs =
    [
        "-c", "core.fsmonitor=false",
        "-c", "core.splitIndex=false",
        "rev-parse", "--path-format=absolute",
        "--git-dir", "--git-common-dir", "HEAD", "HEAD^{tree}", "--"
    ];

    public async Task<GitCheckedRevision> CaptureAsync(string repo, CancellationToken cancellationToken = default)
    {
        var status = await runner.RunAsync(repo, CleanStatusArgs, ReadOnlyEnvironment, cancellationToken: cancellationToken);
        if (status.ExitCode == 0 && !status.StdoutTruncated && TryGetCleanStatusHeadSha(status.Stdout, out var statusHeadSha))
        {
            var rev = await runner.RunAsync(repo, CleanRevParseArgs, ReadOnlyEnvironment, cancellationToken: cancellationToken);
            if (rev.ExitCode == 0 && !rev.StdoutTruncated)
            {
                var lines = rev.Stdout.TrimEnd('\n').Split('\n');
                if (lines.Length == 5 && lines[4].TrimEnd('\r') == "--")
                {
                    var gitDir = lines[0].TrimEnd('\r');
                    var gitCommonDir = lines[1].TrimEnd('\r');
                    var cleanHeadSha = lines[2].TrimEnd('\r');
                    var cleanTreeSha = lines[3].TrimEnd('\r');
                    if (string.Equals(cleanHeadSha, statusHeadSha, StringComparison.Ordinal)
                        && Path.IsPathFullyQualified(gitDir)
                        && Path.IsPathFullyQualified(gitCommonDir))
                    {
                        GitArgGuard.RequireObjectId(cleanHeadSha, nameof(cleanHeadSha));
                        GitArgGuard.RequireObjectId(cleanTreeSha, nameof(cleanTreeSha));
                        return new(cleanHeadSha, cleanTreeSha, gitDir != gitCommonDir, _time.GetUtcNow());
                    }
                }
            }
        }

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
        return new(headSha, treeSha, linked, _time.GetUtcNow());
    }

    private static bool TryGetCleanStatusHeadSha(string stdout, out string headSha)
    {
        headSha = string.Empty;
        if (stdout.Length == 0 || stdout[^1] != '\0')
            return false;

        string? found = null;
        int start = 0;
        while (start < stdout.Length)
        {
            int nul = stdout.IndexOf('\0', start);
            if (nul < 0)
                return false;

            var record = stdout.AsSpan(start, nul - start);
            start = nul + 1;
            if (!record.StartsWith("# ", StringComparison.Ordinal))
                return false;

            const string branchOidPrefix = "# branch.oid ";
            if (record.StartsWith(branchOidPrefix, StringComparison.Ordinal))
            {
                if (found is not null)
                    return false;

                var value = record[branchOidPrefix.Length..];
                if (value.IsEmpty || value.SequenceEqual("(initial)"))
                    return false;

                found = value.ToString();
            }
        }

        if (found is null)
            return false;

        headSha = found;
        return true;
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
            ReadOnlyEnvironment, cancellationToken: cancellationToken);
        return result.RequireOutput().Trim();
    }
}
