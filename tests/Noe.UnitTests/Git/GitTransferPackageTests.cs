using System.Formats.Tar;
using System.IO.Compression;
using System.Net.Sockets;
using System.Text.Json;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Git;

public sealed class GitTransferPackageTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe transfer tests ");
    private readonly GitProcessRunner _runner = new();
    private readonly GitTransferOptions _options = new(TransferId.New(), ThreadId.New(), new(7), new(11));
    private string Source => Path.Combine(_temp.FullName, "source");
    private string Destination => Path.Combine(_temp.FullName, "destination");
    private string Package => Path.Combine(_temp.FullName, "package");
    private GitTransferPackageExporter Exporter => new(_runner);
    private GitTransferPackageImporter Importer => new(_runner);

    private async Task<string> Git(string repo, params string[] args)
    {
        var result = await _runner.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)}: {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task Init(string path, bool commit = true, string format = "sha1")
    {
        Directory.CreateDirectory(path);
        await Git(path, "init", "-b", "main", "--object-format=" + format);
        await Git(path, "config", "user.name", "Transfer Test");
        await Git(path, "config", "user.email", "test@noe.invalid");
        await Git(path, "config", "commit.gpgSign", "false");
        if (!commit) return;
        foreach (var file in new[] { "split", "staged", "plain", "deleted", "executable", "recreated" })
            File.WriteAllText(Path.Combine(path, file), "base");
        await Git(path, "add", ".");
        await Git(path, "commit", "-m", "initial");
    }

    private async Task Edit(string path)
    {
        File.WriteAllText(Path.Combine(path, "split"), "index");
        File.WriteAllText(Path.Combine(path, "staged"), "index only");
        await Git(path, "add", "split", "staged");
        await Git(path, "rm", "recreated");
        File.WriteAllText(Path.Combine(path, "recreated"), "untracked again");
        File.WriteAllText(Path.Combine(path, "split"), "disk!");
        File.WriteAllBytes(Path.Combine(path, "plain"), [0, 255, 13, 10]);
        File.Delete(Path.Combine(path, "deleted"));
        if (!OperatingSystem.IsWindows())
        {
            var file = Path.Combine(path, "executable");
            File.SetUnixFileMode(file, File.GetUnixFileMode(file) | UnixFileMode.UserExecute);
        }
        var sub = Directory.CreateDirectory(Path.Combine(path, "new folder"));
        File.WriteAllBytes(Path.Combine(sub.FullName, "-new file"), [0, 10, 128, 255]);
    }

    [Theory]
    [InlineData(false, false, "sha1")]
    [InlineData(true, false, "sha256")]
    [InlineData(true, true, "sha1")]
    public async Task EmptyDestinationRestoresHeadRefsAndSplitExactly(bool detached, bool bare, string format)
    {
        await Init(Source, format: format);
        await Git(Source, "branch", "child");
        await Git(Source, "update-ref", "refs/noe/checkpoints/one", "HEAD");
        if (detached) await Git(Source, "switch", "--detach");
        await Edit(Source);
        var status = await Git(Source, "status", "--porcelain=v2", "--untracked-files=all");
        var index = Path.Combine(Source, ".git", "index");
        var before = File.ReadAllBytes(index);
        var objects = Directory.GetFiles(Path.Combine(Source, ".git", "objects"), "*", SearchOption.AllDirectories).Order().ToArray();
        var package = await Exporter.ExportAsync(Source, Package, _options);
        Assert.Equal(before, File.ReadAllBytes(index));
        Assert.Equal(objects, Directory.GetFiles(Path.Combine(Source, ".git", "objects"), "*", SearchOption.AllDirectories).Order());
        Assert.Equal(format, package.Manifest.ObjectFormat);
        Assert.Empty(package.Manifest.CheckpointGaps);
        Assert.Equal(_options.TransferId, package.Manifest.TransferId);
        Assert.Equal(_options.JournalGeneration, package.Manifest.JournalGeneration);
        Assert.Equal(_options.OwnerEpoch, package.Manifest.OwnerEpoch);
        Assert.Empty(package.Manifest.Prerequisites);
        var expectedHead = await Git(Source, "rev-parse", "HEAD");
        var expectedTree = await Git(Source, "write-tree");
        Directory.Delete(Source, true);
        if (bare) await Git(_temp.FullName, "init", "--bare", Destination);
        else Directory.CreateDirectory(Destination);
        var result = await Importer.ImportAsync(Package, Destination, package.ManifestSha256);
        string work = result.WorktreePath;
        Assert.Empty(result.ConflictRefs);
        Assert.Equal(expectedHead, await Git(Destination, "rev-parse", "HEAD"));
        Assert.Equal(expectedHead, await Git(work, "rev-parse", "refs/noe/checkpoints/one"));
        Assert.Equal(expectedHead, await Git(work, "rev-parse", "refs/heads/child"));
        Assert.Equal(detached ? "" : "main", await Git(work, "branch", "--show-current"));
        Assert.Equal(expectedTree, await Git(work, "write-tree"));
        Assert.Equal(status, await Git(work, "status", "--porcelain=v2", "--untracked-files=all"));
        Assert.Equal("index", await Git(work, "show", ":split"));
        Assert.Equal("disk!", File.ReadAllText(Path.Combine(work, "split")));
        Assert.Equal("index only", File.ReadAllText(Path.Combine(work, "staged")));
        Assert.False(File.Exists(Path.Combine(work, "deleted")));
        Assert.Equal(new byte[] { 0, 255, 13, 10 }, File.ReadAllBytes(Path.Combine(work, "plain")));
        Assert.Equal(new byte[] { 0, 10, 128, 255 }, File.ReadAllBytes(Path.Combine(work, "new folder", "-new file")));
        Assert.Equal("untracked again", File.ReadAllText(Path.Combine(work, "recreated")));
        if (!OperatingSystem.IsWindows())
            Assert.True(File.GetUnixFileMode(Path.Combine(work, "executable")).HasFlag(UnixFileMode.UserExecute));
    }

    [Fact]
    public async Task IncrementalRequiresBaseAndCanFallBackBeforeDelivery()
    {
        await Init(Source);
        await Git(_temp.FullName, "clone", Source, Destination);
        await Git(Destination, "branch", "unrelated");
        var id = await Git(Source, "rev-parse", "HEAD");
        File.WriteAllText(Path.Combine(Source, "split"), "next commit");
        await Git(Source, "commit", "-am", "change");
        var incremental = _options with { DestinationBaseCommits = [id], DestinationRepository = Destination };
        var package = await Exporter.ExportAsync(Source, Package, incremental);
        Assert.Equal([id], package.Manifest.Prerequisites);
        var empty = _temp.CreateSubdirectory("empty").FullName;
        var ex = await Assert.ThrowsAsync<GitTransferException>(() => Importer.ImportAsync(Package, empty));
        Assert.Equal(GitTransferError.MissingPrerequisites, ex.Error);
        Assert.Empty(Directory.EnumerateFileSystemEntries(empty));
        await Init(empty, commit: false);
        var before = Snapshot(empty);
        ex = await Assert.ThrowsAsync<GitTransferException>(() => Importer.ImportAsync(Package, empty));
        Assert.Equal(GitTransferError.MissingPrerequisites, ex.Error);
        Assert.Equal(before, Snapshot(empty));
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal(id, await Git(Destination, "rev-parse", "unrelated"));
        Assert.Equal(await Git(Source, "rev-parse", "HEAD"), await Git(Destination, "rev-parse", "HEAD"));
        Assert.Equal("next commit", File.ReadAllText(Path.Combine(Destination, "split")));

        var full = Package + "-fallback";
        var fallback = await Exporter.ExportAsync(Source, full, incremental with { DestinationRepository = empty });
        Assert.Empty(fallback.Manifest.Prerequisites);
        var evacuation = await Exporter.ExportAsync(Source, Package + "-full", incremental with { SelfContained = true });
        Assert.Equal(fallback.ManifestSha256, evacuation.ManifestSha256);
        await Importer.ImportAsync(full, empty);
        Assert.Equal(await Git(Source, "rev-parse", "HEAD"), await Git(empty, "rev-parse", "HEAD"));
    }

    [Fact]
    public async Task LinkedWorktreesUseTheirOwnIndexesAndPreserveMainWorktrees()
    {
        await Init(Source);
        await Git(_temp.FullName, "clone", Source, Destination);
        var from = Source + "-linked";
        var to = Destination + "-linked";
        await Git(Source, "worktree", "add", "-b", "thread", from, "HEAD");
        await Git(Destination, "worktree", "add", "--detach", to, "HEAD");
        await Edit(from);
        var original = File.ReadAllBytes(Path.Combine(Destination, ".git", "index"));
        await Exporter.ExportAsync(from, Package, _options);
        await Importer.ImportAsync(Package, to);
        Assert.Equal("thread", await Git(to, "branch", "--show-current"));
        Assert.Equal(await Git(from, "status", "--porcelain=v2"), await Git(to, "status", "--porcelain=v2"));
        Assert.Equal(await Git(from, "write-tree"), await Git(to, "write-tree"));
        Assert.Equal(original, File.ReadAllBytes(Path.Combine(Destination, ".git", "index")));
        Assert.Equal("base", File.ReadAllText(Path.Combine(Destination, "split")));
    }

    [Fact]
    public async Task UnbornHeadAndIgnoredOptInAreDeterministic()
    {
        await Init(Source, commit: false);
        File.WriteAllText(Path.Combine(Source, ".gitignore"), "*.cache\n");
        await Git(Source, "add", ".gitignore");
        File.WriteAllText(Path.Combine(Source, "ignored.cache"), "included");
        File.WriteAllText(Path.Combine(Source, ".env"), "excluded");
        File.WriteAllText(Path.Combine(Source, "large"), new string('x', 500));
        if (!OperatingSystem.IsWindows()) File.CreateSymbolicLink(Path.Combine(Source, "escape"), "../outside");
        var options = _options with { IncludeIgnored = true, Limits = new(MaxFileBytes: 100) };
        var package = await Exporter.ExportAsync(Source, Package, options);
        var repeat = await Exporter.ExportAsync(Source, Package + "-repeat", options);
        Assert.Equal(package.ManifestSha256, repeat.ManifestSha256);
        var standard = await Exporter.ExportAsync(Source, Package + "-default", _options);
        Assert.DoesNotContain("ignored.cache", standard.Manifest.UntrackedPaths);
        Assert.Contains(new GitTransferCheckpointGap(".env", "Confidential"), package.Manifest.CheckpointGaps);
        Assert.Contains(new GitTransferCheckpointGap("large", "Oversized"), package.Manifest.CheckpointGaps);
        if (!OperatingSystem.IsWindows())
            Assert.Contains(new GitTransferCheckpointGap("escape", "SymbolicLink"), package.Manifest.CheckpointGaps);
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal("refs/heads/main", await Git(Destination, "symbolic-ref", "HEAD"));
        Assert.NotEqual(0, (await _runner.RunAsync(Destination, ["rev-parse", "--verify", "HEAD"])).ExitCode);
        Assert.Equal("included", File.ReadAllText(Path.Combine(Destination, "ignored.cache")));
        Assert.False(File.Exists(Path.Combine(Destination, ".env")));
    }

    [Theory]
    [InlineData("repository.bundle")]
    [InlineData("manifest.json")]
    [InlineData("manifest.sha256")]
    [InlineData("untracked.tar")]
    public async Task CorruptionIsRejectedBeforeAnyDestinationWrite(string name)
    {
        await Init(Source);
        await Init(Destination);
        await Exporter.ExportAsync(Source, Package, _options);
        var before = Snapshot(Destination);
        File.AppendAllText(Path.Combine(Package, name), "!");
        await Assert.ThrowsAsync<InvalidDataException>(() => Importer.ImportAsync(Package, Destination));
        Assert.Equal(before, Snapshot(Destination));
    }

    private static string[] Snapshot(string root) => Directory.GetFiles(root, "*", SearchOption.AllDirectories)
        .Order().Select(path => path + " " + Sha256Digest.Compute(File.ReadAllBytes(path))).ToArray();

    [Fact]
    public async Task RewrittenReceiptCannotOverridePinnedDigestOrTreeVerification()
    {
        await Init(Source);
        var package = await Exporter.ExportAsync(Source, Package, _options);
        var manifest = package.Manifest;
        void Rewrite(GitTransferManifest value)
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(value, NoeJsonConventions.Options);
            File.WriteAllBytes(Path.Combine(Package, "manifest.json"), bytes);
            File.WriteAllText(Path.Combine(Package, "manifest.sha256"), Sha256Digest.Compute(bytes).Value);
        }
        Rewrite(manifest with { OwnerEpoch = manifest.OwnerEpoch.Next() });
        await Assert.ThrowsAsync<InvalidDataException>(() => Importer.ImportAsync(Package, Destination, package.ManifestSha256));
        Rewrite(manifest with { SchemaVersion = 99 });
        await Assert.ThrowsAsync<InvalidDataException>(() => Importer.ImportAsync(Package, Destination));
        Rewrite(manifest with { Index = manifest.Index with { Sha256 = Sha256Digest.New() } });
        await Assert.ThrowsAsync<InvalidDataException>(() => Importer.ImportAsync(Package, Destination));
        Rewrite(manifest with { Refs = [.. manifest.Refs, new("refs/heads/invalid", manifest.Index.ObjectId)] });
        await Assert.ThrowsAsync<InvalidDataException>(() => Importer.ImportAsync(Package, Destination));
        Assert.False(Directory.Exists(Destination));
    }

    [Fact]
    public async Task ShallowHistoryAndCheckpointTreeSurviveSourceRemoval()
    {
        await Init(Source);
        File.WriteAllText(Path.Combine(Source, "split"), "tip");
        await Git(Source, "commit", "-am", "second commit");
        var shallow = Source + "-shallow";
        await Git(_temp.FullName, "clone", "--depth=1", "--no-local", Source, shallow);
        var id = await Git(shallow, "rev-parse", "HEAD");
        File.WriteAllText(Path.Combine(shallow, "split"), "checkpoint only");
        await Git(shallow, "add", "split");
        var tree = await Git(shallow, "write-tree");
        await Git(shallow, "update-ref", "refs/noe/checkpoints/tree", tree);
        await Git(shallow, "reset", "--hard");
        var package = await Exporter.ExportAsync(shallow, Package, _options with { SelfContained = true });
        Assert.Equal([id], package.Manifest.ShallowBoundaries);
        Directory.Delete(shallow, true);
        Directory.Delete(Source, true);
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal("true", await Git(Destination, "rev-parse", "--is-shallow-repository"));
        Assert.Equal(id, await Git(Destination, "rev-list", "HEAD"));
        Assert.Equal("checkpoint only", await Git(Destination, "show", "refs/noe/checkpoints/tree:split"));
        await Git(Destination, "fsck", "--full");
    }

    [Fact]
    public async Task EmptyUnbornIndexWithLongNamesAndSpecialFileGap()
    {
        await Init(Source, commit: false);
        using var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        socket.Bind(new UnixDomainSocketEndPoint(Path.Combine(Source, "listener")));
        var name = new string('x', 160);
        File.WriteAllText(Path.Combine(Source, name), "untracked");
        var package = await Exporter.ExportAsync(Source, Package, _options);
        Assert.Contains(new GitTransferCheckpointGap("listener", "SpecialFile"), package.Manifest.CheckpointGaps);
        Assert.False(File.Exists(Path.Combine(Source, ".git", "index")));
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal("untracked", File.ReadAllText(Path.Combine(Destination, name)));
        Assert.Empty(await Git(Destination, "ls-files"));
    }

    [Fact]
    public async Task TrackedDiskBytesBypassAttributesAndUnsafeLinksAreGaps()
    {
        if (OperatingSystem.IsWindows()) return;
        await Init(Source);
        File.WriteAllText(Path.Combine(Source, ".gitattributes"), "*.txt text eol=lf\n");
        File.WriteAllText(Path.Combine(Source, "line.txt"), "a\r\nb\r\n");
        File.CreateSymbolicLink(Path.Combine(Source, "inside"), "line.txt");
        File.CreateSymbolicLink(Path.Combine(Source, "outside"), "../elsewhere");
        await Git(Source, "add", ".");
        var package = await Exporter.ExportAsync(Source, Package, _options);
        Assert.Contains(new GitTransferCheckpointGap("outside", "SymbolicLink"), package.Manifest.CheckpointGaps);
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal("line.txt", new FileInfo(Path.Combine(Destination, "inside")).LinkTarget);
        Assert.Null(new FileInfo(Path.Combine(Destination, "outside")).LinkTarget);
        Assert.Equal("a\r\nb\r\n", File.ReadAllText(Path.Combine(Destination, "line.txt")));
        Assert.Equal(await Git(Source, "write-tree"), await Git(Destination, "write-tree"));
    }

    [Fact]
    public async Task DirtyAndUninitializedSubmodulesAreReportedWithoutRecursing()
    {
        await Init(Source);
        var child = Path.Combine(_temp.FullName, "upstream");
        await Init(child);
        var id = await Git(child, "rev-parse", "HEAD");
        await Git(Source, "-c", "protocol.file.allow=always", "submodule", "add", child, "sub module");
        await Git(Source, "commit", "-m", "add module");
        File.WriteAllText(Path.Combine(Source, "sub module", "split"), "dirty");
        var package = await Exporter.ExportAsync(Source, Package, _options);
        Assert.Contains(new GitTransferCheckpointGap("sub module", "DirtySubmodule"), package.Manifest.CheckpointGaps);
        var module = Assert.Single(package.Manifest.Submodules);
        Assert.True(module.Dirty);
        Assert.Equal(id, module.Commit);
        Assert.Equal(id, module.CheckedOutCommit);
        Assert.Equal(child, module.Url);
        await Importer.ImportAsync(Package, Destination);
        Assert.Equal(await Git(Source, "write-tree"), await Git(Destination, "write-tree"));
        var uninitialized = await Exporter.ExportAsync(Destination, Package + "-uninitialized", _options);
        Assert.Contains(new GitTransferCheckpointGap("sub module", "UninitializedSubmodule"), uninitialized.Manifest.CheckpointGaps);
    }

    [Fact]
    public async Task OversizedTrackedEditRetainsStagedBlobAndCheckpointConflictsKeepBothTrees()
    {
        await Init(Source);
        await Git(_temp.FullName, "clone", Source, Destination);
        var oldTree = await Git(Destination, "write-tree");
        await Git(Destination, "update-ref", "refs/noe/checkpoints/a", oldTree);
        File.WriteAllText(Path.Combine(Source, "split"), "staged");
        await Git(Source, "add", "split");
        var newTree = await Git(Source, "write-tree");
        await Git(Source, "update-ref", "refs/noe/checkpoints/a", newTree);
        File.WriteAllText(Path.Combine(Source, "split"), new string('a', 1024));
        var package = await Exporter.ExportAsync(Source, Package, _options with { Limits = new(MaxFileBytes: 20) });
        Assert.Contains(new GitTransferCheckpointGap("split", "Oversized"), package.Manifest.CheckpointGaps);
        var result = await Importer.ImportAsync(Package, Destination);
        var conflict = Assert.Single(result.ConflictRefs);
        Assert.StartsWith("refs/noe/conflict/", conflict);
        Assert.Equal(oldTree, await Git(Destination, "rev-parse", "refs/noe/checkpoints/a"));
        Assert.Equal(newTree, await Git(Destination, "rev-parse", conflict));
        Assert.Equal("staged", File.ReadAllText(Path.Combine(Destination, "split")));
        Assert.Equal(newTree, await Git(Destination, "write-tree"));
    }

    [Fact]
    public async Task NonFastForwardPreservesBothBranchesAndDirtyDestinationIsRefused()
    {
        await Init(Source);
        await Git(_temp.FullName, "clone", Source, Destination);
        File.WriteAllText(Path.Combine(Source, "split"), "incoming");
        await Git(Source, "commit", "-am", "incoming");
        await Exporter.ExportAsync(Source, Package, _options);
        File.WriteAllText(Path.Combine(Destination, "split"), "local");
        var before = Snapshot(Destination);
        var ex = await Assert.ThrowsAsync<GitTransferException>(() => Importer.ImportAsync(Package, Destination));
        Assert.Equal(GitTransferError.DirtyDestination, ex.Error);
        Assert.Equal(before, Snapshot(Destination));
        await Git(Destination, "-c", "user.name=Local", "-c", "user.email=t@noe.invalid",
            "-c", "commit.gpgSign=false", "commit", "-am", "local");
        var old = await Git(Destination, "rev-parse", "HEAD");
        var result = await Importer.ImportAsync(Package, Destination);
        var conflict = Assert.Single(result.ConflictRefs);
        Assert.StartsWith("refs/heads/noe/conflict/", conflict);
        Assert.Equal(conflict, await Git(Destination, "symbolic-ref", "HEAD"));
        Assert.Equal(old, await Git(Destination, "rev-parse", "main"));
        Assert.Equal("incoming", File.ReadAllText(Path.Combine(Destination, "split")));
    }

    private static MemoryStream Archive(params TarEntry[] entries)
    {
        var stream = new MemoryStream();
        using (var writer = new TarWriter(stream, leaveOpen: true))
            foreach (var entry in entries) writer.WriteEntry(entry);
        stream.Position = 0;
        return stream;
    }

    private static UstarTarEntry Regular(string name, int bytes = 5) =>
        new(TarEntryType.RegularFile, name) { DataStream = new MemoryStream(new byte[bytes]) };

    [Theory]
    [InlineData("../escape")]
    [InlineData("/etc/passwd")]
    [InlineData("a/../../escape")]
    [InlineData("..\\escape")]
    [InlineData("C:\\absolute")]
    [InlineData(".Git/config")]
    [InlineData("sub/.env")]
    [InlineData("a//b")]
    public void UnsafeNamesAreRejected(string path)
    {
        using var archive = Archive(Regular(path));
        Assert.Throws<InvalidDataException>(() => HardenedTarArchive.Extract(archive, Destination));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Destination));
        Assert.False(File.Exists(Path.Combine(_temp.FullName, "escape")));
    }

    [Fact]
    public void EmbeddedNulInTarNameIsRejected()
    {
        using var archive = Archive(Regular("filename"));
        var buffer = archive.GetBuffer();
        buffer[3] = 0;
        Array.Fill(buffer, (byte)' ', 148, 8);
        var checksum = Convert.ToString(buffer.Take(512).Sum(b => (int)b), 8).PadLeft(6, '0');
        System.Text.Encoding.ASCII.GetBytes(checksum + "\0 ").CopyTo(buffer, 148);
        Assert.Throws<InvalidDataException>(() => HardenedTarArchive.Extract(archive, Destination));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Destination));
    }

    [Theory]
    [InlineData(TarEntryType.SymbolicLink)]
    [InlineData(TarEntryType.HardLink)]
    [InlineData(TarEntryType.BlockDevice)]
    [InlineData(TarEntryType.CharacterDevice)]
    [InlineData(TarEntryType.Fifo)]
    public void LinksAndSpecialFilesAreNeverCreated(TarEntryType type)
    {
        var entry = new UstarTarEntry(type, "link");
        if (type is TarEntryType.SymbolicLink or TarEntryType.HardLink)
            entry.LinkName = "../outside";
        var outside = _temp.CreateSubdirectory("outside");
        using var archive = Archive(entry, Regular("link/escape"));
        Assert.Throws<InvalidDataException>(() => HardenedTarArchive.Extract(archive, Destination));
        Assert.Empty(outside.EnumerateFileSystemInfos());
        Assert.Empty(Directory.EnumerateFileSystemEntries(Destination));
    }

    [Fact]
    public void NoWritesThroughExistingLinkChainOrRoot()
    {
        if (OperatingSystem.IsWindows()) return;
        var outside = _temp.CreateSubdirectory("outside").FullName;
        Directory.CreateDirectory(Destination);
        Directory.CreateSymbolicLink(Path.Combine(Destination, "inner"), outside);
        Directory.CreateSymbolicLink(Path.Combine(Destination, "outer"), "inner");
        using var archive = Archive(Regular("outer/sub/escape"));
        Assert.Throws<UnauthorizedAccessException>(() => HardenedTarArchive.Extract(archive, Destination));
        archive.Position = 0;
        Assert.Throws<UnauthorizedAccessException>(() =>
            HardenedTarArchive.Extract(archive, Path.Combine(Destination, "inner", "root")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(outside));
    }

    [Fact]
    public void PrivilegedBitsAreStrippedAndDuplicatesCannotOverwrite()
    {
        var entry = Regular("bin/tool");
        entry.Mode = (UnixFileMode)0xfff;
        using var archive = Archive(entry, Regular("bin/tool", 90));
        Assert.Throws<InvalidDataException>(() => HardenedTarArchive.Extract(archive, Destination));
        var file = Path.Combine(Destination, "bin", "tool");
        Assert.Equal(5, new FileInfo(file).Length);
        if (!OperatingSystem.IsWindows()) Assert.Equal((UnixFileMode)0x1ed, File.GetUnixFileMode(file));
    }

    [Theory]
    [InlineData(9, 2, 5, 12)]
    [InlineData(10, 1, 5, 12)]
    [InlineData(10, 2, 4, 12)]
    [InlineData(10, 2, 5, 2)]
    public void TarResourceLimitsAreEnforced(int bytes, int count, int single, int path)
    {
        using var archive = Archive(Regular("one"), Regular("two"));
        Assert.Throws<InvalidDataException>(() =>
            HardenedTarArchive.Extract(archive, Destination, new(bytes, count, single, path)));
    }

    [Fact]
    public void PaxDirectoriesAndCompressedFilesRoundTripWithLimits()
    {
        using var archive = Archive(new PaxTarEntry(TarEntryType.Directory, "sub/"),
            new PaxTarEntry(TarEntryType.RegularFile, "sub/file") { DataStream = new MemoryStream([1, 2, 3]) });
        using var compressed = new MemoryStream();
        using (var gzip = new GZipStream(compressed, CompressionLevel.Fastest, leaveOpen: true))
            archive.CopyTo(gzip);
        compressed.Position = 0;
        HardenedTarArchive.Extract(compressed, Destination, new(MaxTotalBytes: 3, MaxFiles: 2), gzip: true);
        Assert.Equal(new byte[] { 1, 2, 3 }, File.ReadAllBytes(Path.Combine(Destination, "sub", "file")));
    }

    [Fact]
    public void ExcessiveCompressionRatioIsRejectedBeforeExtraction()
    {
        using var archive = Archive(Regular("zeros", 1024 * 1024));
        using var compressed = new MemoryStream();
        using (var gzip = new GZipStream(compressed, CompressionLevel.Optimal, leaveOpen: true))
            archive.CopyTo(gzip);
        compressed.Position = 0;
        Assert.Throws<InvalidDataException>(() =>
            HardenedTarArchive.Extract(compressed, Destination, new(MaxCompressionRatio: 5), gzip: true));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Destination));
    }

    public void Dispose() => _temp.Delete(recursive: true);
}
