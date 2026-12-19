using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Primitives;

namespace Noe.Git.Transfer;

// One private repository per operation. All generated objects, refs and temporary indexes live
// here. The real repository is only an alternate object source until import has passed preflight.
internal sealed class TransferGit(GitProcessRunner runner, CancellationToken token) : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-transfer-");
    public string Temp => _temp.FullName;
    public string Store => Path.Combine(Temp, "store");
    public string GitDir => Path.Combine(Store, ".git");

    public Task<GitProcessResult> RunAsync(string repo, params string[] args) =>
        RunWithAsync(repo, null, args);

    public Task<GitProcessResult> RunWithAsync(string repo, Dictionary<string, string?>? extra, params string[] args) =>
        RunWithInputAsync(repo, ReadOnlyMemory<byte>.Empty, extra, args);

    public Task<GitProcessResult> RunWithInputAsync(string repo, ReadOnlyMemory<byte> standardInput,
        Dictionary<string, string?>? extra, params string[] args)
    {
        GitArgGuard.RejectLeadingDash(args[0], nameof(args));
        var env = new Dictionary<string, string?>
        {
            ["GIT_NO_REPLACE_OBJECTS"] = "1", ["GIT_NO_LAZY_FETCH"] = "1",
            ["GIT_OPTIONAL_LOCKS"] = "0", ["GIT_LFS_SKIP_SMUDGE"] = "1",
            ["GIT_AUTHOR_NAME"] = "Noe", ["GIT_COMMITTER_NAME"] = "Noe",
            ["GIT_AUTHOR_EMAIL"] = "transfer@noe.invalid", ["GIT_COMMITTER_EMAIL"] = "transfer@noe.invalid"
        };
        if (args[0] == "commit-tree")
            env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = "@1000000000 +0000";
        if (extra != null)
            foreach (var (key, value) in extra) env[key] = value;
        return runner.RunAsync(repo, ["-c", "core.hooksPath=" + Path.Combine(Temp, "no-hooks"),
            "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "pack.threads=1",
            "-c", "commit.gpgSign=false", "-c", "submodule.recurse=false", .. args],
            standardInput, env, cancellationToken: token);
    }

    public async Task<string> OutputAsync(string repo, params string[] args) =>
        (await RunAsync(repo, args)).RequireOutput().TrimEnd('\n', '\r');

    public async Task<string?> OptionalAsync(string repo, params string[] args)
    {
        var result = await RunAsync(repo, args);
        return result.ExitCode == 1 ? null : result.RequireOutput().TrimEnd('\n', '\r');
    }

    public async Task InitializeAsync(string format, string? alternateRepo)
    {
        if (format is not ("sha1" or "sha256")) throw new InvalidDataException("Unsupported object format.");
        await OutputAsync(Temp, "init", "--template=", "--object-format=" + format, Store);
        Directory.CreateDirectory(Path.Combine(GitDir, "info"));
        // Capture disk bytes, independent of source/destination clean/smudge filters and line endings.
        File.WriteAllText(Path.Combine(GitDir, "info", "attributes"), "* -text -crlf -ident -filter -working-tree-encoding\n");
        if (alternateRepo == null) return;
        var objects = await OutputAsync(alternateRepo, "rev-parse", "--path-format=absolute", "--git-path", "objects");
        if (!Path.IsPathFullyQualified(objects) || objects.Contains('\n') || objects.Contains('\r'))
            throw new InvalidDataException("Ambiguous Git object directory.");
        var info = Directory.CreateDirectory(Path.Combine(GitDir, "objects", "info"));
        File.WriteAllText(Path.Combine(info.FullName, "alternates"), objects + "\n");
    }

    public static string[] Records(string output)
    {
        if (output.Contains('\ufffd')) throw new InvalidDataException("Ambiguous UTF-8 in Git output.");
        return output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
    }

    public async Task<GitTransferRef[]> RefsAsync(string repo)
    {
        var listing = await OutputAsync(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/noe/");
        return listing.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(line =>
        {
            var pair = line.Split(' ');
            return new GitTransferRef(pair[0], pair[1]);
        }).OrderBy(r => r.Name, StringComparer.Ordinal).ToArray();
    }

    public async Task<GitTransferHead> HeadAsync(string repo) =>
        new(await OptionalAsync(repo, "symbolic-ref", "-q", "HEAD"),
            await OptionalAsync(repo, "rev-parse", "--verify", "-q", "HEAD"));

    public async Task<string> IndexAsync(string repo)
    {
        var path = await OutputAsync(repo, "rev-parse", "--path-format=absolute", "--git-path", "index");
        var copy = Path.Combine(Temp, "copied-index");
        if (File.Exists(path)) File.Copy(path, copy, overwrite: true);
        else File.Delete(copy);
        // Resolve split indexes against the original worktree. write-tree can refresh its index.
        var result = await RunWithAsync(repo, new()
        {
            ["GIT_INDEX_FILE"] = copy, ["GIT_OBJECT_DIRECTORY"] = Path.Combine(GitDir, "objects")
        }, "write-tree");
        return result.RequireOutput().Trim();
    }

    public async Task<(GitTransferTree Tree, TreeEntry[] Entries)> TreeAsync(string tree)
    {
        GitArgGuard.RequireObjectId(tree, nameof(tree));
        var listing = await OutputAsync(Store, "ls-tree", "-r", "-z", "--full-tree", tree);
        var entries = Records(listing).Select(line =>
        {
            var tab = line.IndexOf('\t');
            var fields = line[..tab].Split(' ');
            var path = line[(tab + 1)..];
            if (!HardenedTarArchive.SafePath(path, 4096)) throw new InvalidDataException("Unsafe tracked path.");
            return new TreeEntry(fields[0], fields[2], path);
        }).ToArray();
        return (new(tree, Sha256Digest.Compute(listing)), entries);
    }

    public async Task<string> WorktreeAsync(string root, string index, TreeEntry[] entries,
        IEnumerable<string>? omitted = null, IEnumerable<string>? keepIndex = null)
    {
        // Start with a fresh stat cache. Untracked files, including staged deletions recreated on
        // disk, are a separate component. Gitlinks are recorded independently, never recursed into.
        await OutputAsync(Store, "read-tree", index);
        if (omitted != null)
            foreach (var paths in omitted.Chunk(128))
                await OutputAsync(Store, ["update-index", "--force-remove", "--", .. paths]);
        var excludes = entries.Where(e => e.Gitlink).Select(e => e.Path).Concat(keepIndex ?? [])
            .Select(path => ":(exclude,literal)" + path);
        var add = await RunWithAsync(root, new() { ["GIT_DIR"] = GitDir, ["GIT_WORK_TREE"] = root },
            ["add", "-u", "--", .. excludes]);
        add.RequireOutput();
        return await OutputAsync(Store, "write-tree");
    }

    public void Dispose()
    {
        if (OperatingSystem.IsWindows())
        {
            var options = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
            foreach (var file in _temp.EnumerateFiles("*", options))
                if (file.IsReadOnly) file.IsReadOnly = false;
        }
        _temp.Delete(recursive: true);
    }
}

internal sealed record TreeEntry(string Mode, string ObjectId, string Path)
{
    public bool Gitlink => Mode == "160000";
}
