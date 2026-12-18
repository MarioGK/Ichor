using Noe.Git.Runner;

namespace Noe.Git.Evidence;

// Both write-tree and merge-tree can create objects. Keep their writes out of the repository.
internal sealed class PrivateGitWorkspace : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-git-");
    private readonly Dictionary<string, string?> _environment = new()
    {
        ["GIT_NO_REPLACE_OBJECTS"] = "1",
        ["GIT_NO_LAZY_FETCH"] = "1",
        ["GIT_OPTIONAL_LOCKS"] = "0"
    };

    public async Task<GitProcessResult> RunAsync(GitProcessRunner runner, string repo,
        string[] args, CancellationToken token) =>
        await runner.RunAsync(repo, ["-c", $"core.hooksPath={_temp.FullName}/hooks",
            "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", .. args],
            _environment, cancellationToken: token);

    public async Task<bool> PrepareAsync(GitProcessRunner runner, string repo, bool copyIndex, CancellationToken token)
    {
        var result = await RunAsync(runner, repo, ["rev-parse", "--path-format=absolute",
            "--git-path", "index", "--git-path", "objects", "--git-dir", "--git-common-dir", "--show-toplevel"], token);
        var paths = result.RequireOutput().TrimEnd('\n').Split('\n').Select(line => line.TrimEnd('\r')).ToArray();
        if (paths.Length != 5 || !paths.All(Path.IsPathFullyQualified))
            throw new InvalidDataException("Ambiguous Git worktree paths.");

        _temp.CreateSubdirectory("hooks");
        var index = Path.Combine(_temp.FullName, "index");
        if (copyIndex && File.Exists(paths[0]))
            File.Copy(paths[0], index);
        _environment["GIT_INDEX_FILE"] = index;
        _environment["GIT_OBJECT_DIRECTORY"] = _temp.CreateSubdirectory("objects").FullName;
        // Git accepts C-quoted entries, including paths containing the alternates list separator.
        _environment["GIT_ALTERNATE_OBJECT_DIRECTORIES"] =
            "\"" + paths[1].Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        return paths[2] != paths[3];
    }

    public void Dispose()
    {
        if (OperatingSystem.IsWindows())
        {
            var options = new EnumerationOptions
            {
                RecurseSubdirectories = true,
                AttributesToSkip = FileAttributes.ReparsePoint,
                IgnoreInaccessible = false
            };
            foreach (var file in _temp.EnumerateFiles("*", options))
                if (file.IsReadOnly) file.IsReadOnly = false;
        }
        _temp.Delete(recursive: true);
    }
}
