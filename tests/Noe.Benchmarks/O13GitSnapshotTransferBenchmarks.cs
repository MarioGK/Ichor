using BenchmarkDotNet.Attributes;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Primitives;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O13GitSnapshotTransferBenchmarks
{
    private readonly GitProcessRunner _runner = new();
    private GitEvidenceSnapshotter _snapshotter = null!;
    private GitTransferPackageExporter _exporter = null!;
    private GitTransferOptions _transferOptions = null!;
    private DirectoryInfo _tempRoot = null!;
    private string _cleanRepo = null!;
    private string _dirtyRepo = null!;
    private string _exportRepo = null!;
    private string _exportPackagesDir = null!;
    private int _exportCounter;

    [GlobalSetup]
    public void GlobalSetup()
    {
        _snapshotter = new GitEvidenceSnapshotter(_runner);
        _exporter = new GitTransferPackageExporter(_runner);
        _transferOptions = new GitTransferOptions(TransferId.New(), ThreadId.New(), new(1), new(1));

        _tempRoot = Directory.CreateTempSubdirectory("noe-bench-o13-");
        _cleanRepo = Path.Combine(_tempRoot.FullName, "clean-repo");
        _dirtyRepo = Path.Combine(_tempRoot.FullName, "dirty-repo");
        _exportRepo = Path.Combine(_tempRoot.FullName, "export-repo");
        _exportPackagesDir = Path.Combine(_tempRoot.FullName, "packages");
        Directory.CreateDirectory(_exportPackagesDir);

        InitRepo(_cleanRepo, fileCount: 32, extraRefCount: 0, dirty: false, untrackedFiles: 0);
        File.WriteAllText(Path.Combine(_cleanRepo, "build.log"), "ignored artifact");

        InitRepo(_dirtyRepo, fileCount: 32, extraRefCount: 0, dirty: true, untrackedFiles: 2);
        InitRepo(_exportRepo, fileCount: 24, extraRefCount: 20, dirty: true, untrackedFiles: 8);
    }

    [IterationCleanup(Target = nameof(ExportTransferPackage))]
    public void CleanupExportPackages()
    {
        if (!Directory.Exists(_exportPackagesDir))
            return;

        foreach (var dir in Directory.EnumerateDirectories(_exportPackagesDir))
            Directory.Delete(dir, recursive: true);
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        if (_tempRoot.Exists)
            _tempRoot.Delete(recursive: true);
    }

    [Benchmark(Description = "Snapshotter clean worktree")]
    public Task<GitCheckedRevision> SnapshotCleanWorktree() =>
        _snapshotter.CaptureAsync(_cleanRepo);

    [Benchmark(Description = "Snapshotter dirty worktree")]
    public Task<GitCheckedRevision> SnapshotDirtyWorktree() =>
        _snapshotter.CaptureAsync(_dirtyRepo);

    [Benchmark(Description = "Transfer package export (20 refs + 8 untracked)")]
    public Task<GitTransferPackage> ExportTransferPackage()
    {
        var packageDir = Path.Combine(_exportPackagesDir, $"pkg-{Interlocked.Increment(ref _exportCounter)}");
        return _exporter.ExportAsync(_exportRepo, packageDir, _transferOptions);
    }

    private void InitRepo(string path, int fileCount, int extraRefCount, bool dirty, int untrackedFiles)
    {
        Directory.CreateDirectory(path);
        RunGit(path, "init", "-b", "main");
        RunGit(path, "config", "user.name", "Noe Bench");
        RunGit(path, "config", "user.email", "bench@noe.invalid");
        RunGit(path, "config", "commit.gpgSign", "false");

        File.WriteAllText(Path.Combine(path, ".gitignore"), "*.log\n");
        var srcDir = Path.Combine(path, "src");
        Directory.CreateDirectory(srcDir);
        for (var i = 0; i < fileCount; i++)
            File.WriteAllText(Path.Combine(srcDir, $"file-{i:D3}.txt"), $"tracked content {i}\n" + new string('a', 512));

        RunGit(path, "add", ".");
        RunGit(path, "commit", "-m", "initial");

        for (var i = 0; i < extraRefCount; i++)
        {
            var refName = i % 2 == 0 ? $"refs/heads/topic-{i:D2}" : $"refs/noe/checkpoints/cp-{i:D2}";
            RunGit(path, "update-ref", refName, "HEAD");
        }

        if (dirty)
            File.WriteAllText(Path.Combine(srcDir, "file-000.txt"), "modified tracked content\n");

        if (untrackedFiles > 0)
        {
            var extraDir = Path.Combine(path, "untracked");
            Directory.CreateDirectory(extraDir);
            var payload = new string('x', 8192);
            for (var i = 0; i < untrackedFiles; i++)
                File.WriteAllText(Path.Combine(extraDir, $"scratch-{i:D2}.txt"), payload);
        }
    }

    private void RunGit(string repo, params string[] args)
    {
        var result = _runner.RunAsync(repo, args).GetAwaiter().GetResult();
        if (result.ExitCode != 0)
            throw new InvalidOperationException($"git {string.Join(' ', args)} failed ({result.ExitCode}): {result.Stderr}");
    }
}
