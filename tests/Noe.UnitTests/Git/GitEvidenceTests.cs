using Noe.Git.Evidence;
using Noe.Git.Guards;
using Noe.Git.Runner;

namespace Noe.UnitTests.Git;

public sealed class GitEvidenceTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe git tests ");
    private readonly GitProcessRunner _runner = new();
    private string Repo => Path.Combine(_temp.FullName, "repo");

    private async Task<string> GitAsync(string repo, params string[] args)
    {
        var result = await _runner.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)}: {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task InitAsync(string repo, bool commit = true, string format = "sha1")
    {
        Directory.CreateDirectory(repo);
        await GitAsync(repo, "init", "-b", "main", $"--object-format={format}");
        await GitAsync(repo, "config", "user.name", "Noe Tests");
        await GitAsync(repo, "config", "user.email", "noe@example.invalid");
        await GitAsync(repo, "config", "commit.gpgSign", "false");
        if (commit)
            await CommitAsync(repo, "initial");
    }

    private async Task CommitAsync(string repo, string content)
    {
        File.WriteAllText(Path.Combine(repo, "tracked"), content);
        await GitAsync(repo, "add", "tracked");
        await GitAsync(repo, "commit", "-m", content);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SnapshotPreservesIndexHeadAndObjects(bool linked)
    {
        await InitAsync(Repo);
        var work = Repo;
        if (linked)
        {
            work = Path.Combine(_temp.FullName, "linked tree");
            await GitAsync(Repo, "worktree", "add", "--detach", work, "HEAD");
            Assert.True(File.Exists(Path.Combine(work, ".git")));
        }
        var snapshots = new GitEvidenceSnapshotter(_runner);
        var head = await GitAsync(work, "rev-parse", "HEAD");
        var clean = await snapshots.CaptureAsync(work);
        Assert.Equal(linked, clean.IsLinkedWorktree);
        Assert.Equal(head, clean.HeadSha);
        Assert.Equal(await snapshots.ResolveCommitTreeAsync(work, head), clean.TreeSha);

        var tracked = Path.Combine(work, "tracked");
        File.WriteAllText(tracked, "staged");
        await GitAsync(work, "add", "tracked");
        File.WriteAllText(tracked, "unstaged");
        var index = await GitAsync(work, "rev-parse", "--path-format=absolute", "--git-path", "index");
        var objects = await GitAsync(work, "rev-parse", "--path-format=absolute", "--git-path", "objects");
        var bytes = File.ReadAllBytes(index);
        var originalObjects = Directory.GetFiles(objects, "*", SearchOption.AllDirectories).Order().ToArray();

        var result = await snapshots.RunWithMutationGuardAsync(work, async token =>
        {
            await File.WriteAllTextAsync(Path.Combine(work, "new"), "mutation", token);
            return 0;
        });
        Assert.Equal(0, result.Result);
        Assert.NotEqual(clean.TreeSha, result.Before.TreeSha);
        Assert.True(result.TreeChanged);
        Assert.Equal(head, await GitAsync(work, "rev-parse", "HEAD"));
        Assert.Equal(bytes, File.ReadAllBytes(index));
        Assert.Equal(originalObjects, Directory.GetFiles(objects, "*", SearchOption.AllDirectories).Order().ToArray());
        Assert.Equal(result.After.TreeSha, (await snapshots.CaptureAsync(work)).TreeSha);
    }

    [Fact]
    public async Task UnbornHeadNeedsNoRealIndex()
    {
        await InitAsync(Repo, commit: false);
        File.WriteAllText(Path.Combine(Repo, "new"), "new content");
        var snapshots = new GitEvidenceSnapshotter(_runner);
        var captured = await snapshots.CaptureAsync(Repo);
        Assert.Null(captured.HeadSha);
        Assert.False(File.Exists(Path.Combine(Repo, ".git", "index")));
        await GitAsync(Repo, "add", "new");
        Assert.Equal(await GitAsync(Repo, "write-tree"), captured.TreeSha);
        await Assert.ThrowsAsync<ArgumentException>(() => snapshots.ResolveCommitTreeAsync(Repo, "HEAD"));
        await Assert.ThrowsAsync<ArgumentException>(() => snapshots.ResolveCommitTreeAsync(Repo, new string('g', 40)));
    }

    [Fact]
    public async Task Sha256CommitResolutionIgnoresReplacementObjects()
    {
        await InitAsync(Repo, format: "sha256");
        var original = await GitAsync(Repo, "rev-parse", "HEAD");
        var tree = await GitAsync(Repo, "rev-parse", "HEAD^{tree}");
        await CommitAsync(Repo, "replacement");
        await GitAsync(Repo, "replace", original, "HEAD");
        Assert.NotEqual(tree, await GitAsync(Repo, "rev-parse", original + "^{tree}"));
        var snapshots = new GitEvidenceSnapshotter(_runner);
        Assert.Equal(tree, await snapshots.ResolveCommitTreeAsync(Repo, original));
        var check = await snapshots.RunWithMutationGuardAsync(Repo, _ => Task.FromResult(1));
        Assert.False(check.TreeChanged);
        Assert.Equal(1, check.Result);
    }

    [Fact]
    public async Task CleanMergeIsInsufficientUntilSquashLands()
    {
        await InitAsync(Repo);
        await GitAsync(Repo, "switch", "-c", "topic");
        await CommitAsync(Repo, "one");
        await CommitAsync(Repo, "two");
        var tip = await GitAsync(Repo, "rev-parse", "HEAD");
        await GitAsync(Repo, "switch", "main");
        var cleaner = new GitLandedBranchCleaner(_runner);
        Assert.False(await cleaner.IsLandedInTargetAsync(Repo, "main", tip));
        await GitAsync(Repo, "merge", "--squash", "topic");
        await GitAsync(Repo, "commit", "-m", "squash");
        Assert.NotEqual(tip, await GitAsync(Repo, "rev-parse", "main"));
        Assert.True(await cleaner.IsLandedInTargetAsync(Repo, "main", tip));
    }

    [Fact]
    public async Task AtomicDeletePreservesMovedBranch()
    {
        await InitAsync(Repo);
        var original = await GitAsync(Repo, "rev-parse", "HEAD");
        await GitAsync(Repo, "switch", "-c", "topic");
        await CommitAsync(Repo, "new push");
        var moved = await GitAsync(Repo, "rev-parse", "HEAD");
        await GitAsync(Repo, "switch", "main");
        var cleaner = new GitLandedBranchCleaner(_runner);
        Assert.False(await cleaner.DeleteIfTipMatchesAsync(Repo, "refs/heads/topic", original));
        Assert.Equal(moved, await GitAsync(Repo, "rev-parse", "topic"));
        Assert.True(await cleaner.DeleteIfTipMatchesAsync(Repo, "refs/heads/topic", moved));
        Assert.Empty(await GitAsync(Repo, "branch", "--list", "topic"));
    }

    [Fact]
    public void RejectsOptionsTraversalAndLinkedParents()
    {
        Assert.Throws<ArgumentException>(() => GitArgGuard.RejectLeadingDash("--help", "ref"));
        Directory.CreateDirectory(Repo);
        var outside = _temp.CreateSubdirectory("outside");
        Assert.Throws<UnauthorizedAccessException>(() => SymlinkGuard.EnsureNoEscapingSymlinks(Repo, "../outside"));
        Directory.CreateSymbolicLink(Path.Combine(Repo, "link"), outside.FullName);
        Assert.Throws<UnauthorizedAccessException>(() => SymlinkGuard.EnsureNoEscapingSymlinks(Repo, "link/new"));
        Assert.Throws<UnauthorizedAccessException>(() => SymlinkGuard.EnsureNoEscapingSymlinks(Repo, "link/../new"));
        SymlinkGuard.EnsureNoEscapingSymlinks(Repo, "safe/new");
    }

    [Theory]
    [InlineData("git@GitHub.com:OWNER/Repo.git")]
    [InlineData("ssh://git@github.com/owner/Repo")]
    [InlineData("https://github.COM/Owner/repo.git/")]
    public void RemoteTransportsShareIdentity(string remote) =>
        Assert.Equal("github.com/owner/repo", GitRepoIdentity.CanonicalKey(remote));

    [Fact]
    public async Task GapScanExcludesSecretsLargeFilesNestedReposAndPointers()
    {
        await InitAsync(Repo);
        File.WriteAllText(Path.Combine(Repo, ".gitignore"), "ignored\n");
        await GitAsync(Repo, "add", ".gitignore");
        string[] secrets = [".env", ".env.local", "id_ed25519", "credentials.json", "private.PEM", "secrets.txt"];
        foreach (var name in secrets.Append("ignored").Append("file with spaces"))
            File.WriteAllText(Path.Combine(Repo, name), "data");
        using (var file = File.Create(Path.Combine(Repo, "huge")))
            file.SetLength(50L * 1024 * 1024 + 1);
        File.WriteAllText(Path.Combine(Repo, "pointer"), "version https://git-lfs.github.com/spec/v1\noid sha256:" + new string('a', 64) + "\nsize 42\n");
        await InitAsync(Path.Combine(Repo, "inner"));

        var scan = await new CheckpointGapScanner(_runner).ScanAsync(Repo);
        Assert.Equal(["file with spaces"], scan.IncludedPaths);
        foreach (var secret in secrets)
            Assert.Contains(new CheckpointGap(secret, CheckpointGapKind.Confidential), scan.Gaps);
        Assert.Contains(new CheckpointGap("huge", CheckpointGapKind.Oversized), scan.Gaps);
        Assert.Contains(new CheckpointGap("pointer", CheckpointGapKind.LfsPointer), scan.Gaps);
        Assert.Contains(new CheckpointGap("inner", CheckpointGapKind.NestedRepository), scan.Gaps);
        Assert.DoesNotContain(scan.Gaps, gap => gap.Path == "ignored");
    }

    [Fact]
    public async Task DirtySubmoduleIsAGap()
    {
        await InitAsync(Repo);
        var child = Path.Combine(_temp.FullName, "child");
        await InitAsync(child);
        await GitAsync(Repo, "-c", "protocol.file.allow=always", "submodule", "add", child, "sub module");
        await GitAsync(Repo, "commit", "-m", "add submodule");
        var scanner = new CheckpointGapScanner(_runner);
        Assert.Empty((await scanner.ScanAsync(Repo)).Gaps);
        File.WriteAllText(Path.Combine(Repo, "sub module", "tracked"), "dirty");
        Assert.Contains(new CheckpointGap("sub module", CheckpointGapKind.DirtySubmodule),
            (await scanner.ScanAsync(Repo)).Gaps);
    }

    [Fact]
    public async Task RunnerBoundsPipesAndPassesLiteralArgumentsAndEnvironment()
    {
        var limited = new GitProcessRunner(8);
        var output = await limited.RunAsync(_temp.FullName, ["--version"]);
        Assert.True(output.StdoutTruncated);
        Assert.Equal(8, output.Stdout.Length);
        var error = await limited.RunAsync(_temp.FullName, ["--invalid-argument"]);
        Assert.True(error.StderrTruncated);
        Assert.Equal(8, error.Stderr.Length);
        var env = new Dictionary<string, string?> { ["GIT_AUTHOR_NAME"] = "Test Person", ["GIT_AUTHOR_EMAIL"] = "test@example.invalid" };
        var ident = await _runner.RunAsync(_temp.FullName, ["var", "GIT_AUTHOR_IDENT"], env);
        Assert.StartsWith("Test Person <test@example.invalid>", ident.Stdout);
        var value = "a b ; $HOME *";
        Assert.Equal(value, await GitAsync(_temp.FullName, "-c", "test.value=" + value, "config", "test.value"));
    }

    [Fact]
    public async Task TimeoutReturns124()
    {
        var timed = await _runner.RunAsync(_temp.FullName, ["-c", "alias.pause=!sleep 20", "pause"],
            timeout: TimeSpan.FromMilliseconds(300));
        Assert.Equal(124, timed.ExitCode);
    }

    [Fact]
    public async Task CleanFastPathRequiresMatchingPorcelainV2HeadAndHandlesUnbornRepo()
    {
        await InitAsync(Repo, commit: false);
        var snapshots = new GitEvidenceSnapshotter(_runner);
        var unborn = await snapshots.CaptureAsync(Repo);
        Assert.Null(unborn.HeadSha);

        await CommitAsync(Repo, "v1");
        var head = await GitAsync(Repo, "rev-parse", "HEAD");
        var clean = await snapshots.CaptureAsync(Repo);
        Assert.Equal(head, clean.HeadSha);

        var method = typeof(GitEvidenceSnapshotter).GetMethod(
            "TryGetCleanStatusHeadSha",
            System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!;
        bool Invoke(string stdout, out string sha)
        {
            object?[] args = [stdout, null];
            var ok = (bool)method.Invoke(null, args)!;
            sha = (string)args[1]!;
            return ok;
        }

        Assert.True(Invoke($"# branch.oid {head}\0# branch.head main\0", out var parsed));
        Assert.Equal(head, parsed);
        Assert.False(Invoke("# branch.oid (initial)\0# branch.head main\0", out _));
        Assert.False(Invoke($"# branch.oid {head}\0? untracked.txt\0", out _));
        Assert.False(Invoke($"# branch.oid {head}\0# branch.oid {head}\0", out _));
        Assert.False(Invoke($"# branch.oid {head}", out _));
        Assert.False(Invoke(string.Empty, out _));
    }

    public void Dispose() => _temp.Delete(recursive: true);
}
