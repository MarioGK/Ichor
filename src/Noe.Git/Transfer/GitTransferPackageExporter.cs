using System.Buffers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;
using static Noe.Git.Transfer.GitTransferPackage;

namespace Noe.Git.Transfer;

/// <summary>Export a frozen worktree into a new or empty directory outside the source repository.</summary>
public sealed class GitTransferPackageExporter(GitProcessRunner runner, DirectorySync? sync = null)
{
    public async Task<GitTransferPackage> ExportAsync(string repository, string packageDirectory,
        GitTransferOptions options, CancellationToken cancellationToken = default)
    {
        options.Limits.Validate();
        using var git = new TransferGit(runner, cancellationToken);
        var root = await git.OutputAsync(repository, "rev-parse", "--show-toplevel");
        var output = Path.GetFullPath(packageDirectory);
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(output)!, output);
        var relative = Path.GetRelativePath(root, output);
        if (!Path.IsPathRooted(relative) && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            throw new ArgumentException("The package directory must be outside the worktree.", nameof(packageDirectory));
        if (Directory.Exists(output) && Directory.EnumerateFileSystemEntries(output).Any())
            throw new IOException("Package directory must be empty.");

        var format = await git.OutputAsync(root, "rev-parse", "--show-object-format");
        await git.InitializeAsync(format, root);
        string[] shallow = [];
        if (await git.OutputAsync(root, "rev-parse", "--is-shallow-repository") == "true")
        {
            var file = await git.OutputAsync(root, "rev-parse", "--path-format=absolute", "--git-path", "shallow");
            shallow = File.ReadAllLines(file).Order(StringComparer.Ordinal).ToArray();
            File.WriteAllLines(Path.Combine(git.GitDir, "shallow"), shallow);
        }

        var head = await git.HeadAsync(root);
        var refs = await git.RefsAsync(root);
        var (index, entries) = await git.TreeAsync(await git.IndexAsync(root));
        var scan = new TransferScan(git, root, options, cancellationToken);
        await scan.ScanAsync(entries);
        var modules = await scan.SubmodulesAsync(entries);
        var workId = await git.WorktreeAsync(root, index.ObjectId, entries, scan.Omitted, scan.KeepIndex);
        var (worktree, _) = await git.TreeAsync(workId);

        // A synthetic pair of commits makes both trees reachable even on an unborn branch or
        // detached HEAD. The private ref is only for transport and never published at destination.
        string[] parent = head.Commit == null ? [] : ["-p", head.Commit];
        var staged = await git.OutputAsync(git.Store, ["commit-tree", index.ObjectId, "-m", "Index", .. parent]);
        var snapshot = await git.OutputAsync(git.Store, "commit-tree", workId, "-p", staged, "-m", "Worktree");
        await UpdateRefsBatchAsync(git, refs, "refs/transfer/snapshot", snapshot);

        var bundle = Path.Combine(git.Temp, Bundle);
        var prerequisites = await CreateBundleAsync(git, bundle, options);
        var tar = Path.Combine(git.Temp, Tar);
        var files = scan.Files;
        Sha256Digest tarDigest;
        using (var stream = new FileStream(tar, FileMode.Create, FileAccess.Write, FileShare.None, bufferSize: 65536))
        using (var hashing = new HashingWriteStream(stream))
        {
            HardenedTarArchive.Create(hashing, root, files, options.Limits, cancellationToken: cancellationToken);
            hashing.Flush();
            stream.Flush(flushToDisk: true);
            tarDigest = hashing.CompleteDigest();
        }

        var manifest = new GitTransferManifest(Schema, options.TransferId, options.ThreadId, options.JournalGeneration,
            options.OwnerEpoch, format, head, index, worktree, refs, prerequisites, shallow, modules, scan.Gaps, files,
            options.IncludeIgnored, await HashAsync(bundle, cancellationToken), tarDigest);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(manifest, Json);
        if (bytes.Length > MaxMetadataBytes) throw new InvalidDataException("Transfer manifest too large.");
        var digest = Sha256Digest.Compute(bytes);
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(output);
        else Directory.CreateDirectory(output, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        MoveOrCopyFile(bundle, Path.Combine(output, Bundle));
        MoveOrCopyFile(tar, Path.Combine(output, Tar));
        File.WriteAllBytes(Path.Combine(output, Metadata), bytes);
        var barrier = sync ?? DirectorySync.Default;
        barrier.SyncTree(output, cancellationToken);
        barrier.Publish(Path.Combine(output, Receipt),
            stream => stream.Write(Encoding.ASCII.GetBytes(digest.Value)));
        return new(manifest, digest);
    }

    private static async Task UpdateRefsBatchAsync(TransferGit git, GitTransferRef[] refs,
        string snapshotRef, string snapshotObjectId)
    {
        var writer = new ArrayBufferWriter<byte>((refs.Length + 1) * 128);
        void AppendUpdate(string name, string objectId)
        {
            GitArgGuard.RejectLeadingDash(name, nameof(refs));
            if (name.Contains('\0'))
                throw new ArgumentException("Git ref name cannot contain NUL.", nameof(refs));
            GitArgGuard.RequireObjectId(objectId, nameof(refs));

            writer.Write("update "u8);
            Encoding.UTF8.GetBytes(name.AsSpan(), writer);
            writer.Write("\0"u8);
            Encoding.ASCII.GetBytes(objectId.AsSpan(), writer);
            writer.Write("\0\0"u8);
        }

        foreach (var item in refs)
            AppendUpdate(item.Name, item.ObjectId);
        AppendUpdate(snapshotRef, snapshotObjectId);

        (await git.RunWithInputAsync(git.Store, writer.WrittenMemory, null, "update-ref", "--no-deref", "--stdin", "-z"))
            .RequireOutput();
    }

    private static void MoveOrCopyFile(string source, string destination)
    {
        try
        {
            File.Move(source, destination);
        }
        catch (IOException ex) when (IsCrossDeviceMoveError(ex))
        {
            using (var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 65536))
            using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, bufferSize: 65536))
            {
                input.CopyTo(output);
                output.Flush(flushToDisk: true);
            }
            File.Delete(source);
        }
    }

    private static bool IsCrossDeviceMoveError(IOException ex)
    {
        if (OperatingSystem.IsWindows())
            return ex.HResult == unchecked((int)0x80070011); // ERROR_NOT_SAME_DEVICE (17)
        // POSIX EXDEV (18) on Linux, macOS, and FreeBSD.
        return ex.HResult == 18;
    }

    private sealed class HashingWriteStream(Stream inner) : Stream
    {
        private readonly IncrementalHash _hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        private bool _disposed;

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override void Flush() => inner.Flush();

        public override Task FlushAsync(CancellationToken cancellationToken) =>
            inner.FlushAsync(cancellationToken);

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        public override void Write(byte[] buffer, int offset, int count)
        {
            inner.Write(buffer, offset, count);
            _hash.AppendData(buffer, offset, count);
        }

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            inner.Write(buffer);
            _hash.AppendData(buffer);
        }

        public override void WriteByte(byte value)
        {
            inner.WriteByte(value);
            _hash.AppendData(MemoryMarshal.CreateReadOnlySpan(ref value, 1));
        }

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await inner.WriteAsync(buffer, cancellationToken);
            _hash.AppendData(buffer.Span);
        }

        public Sha256Digest CompleteDigest()
        {
            Span<byte> digest = stackalloc byte[SHA256.HashSizeInBytes];
            _hash.GetHashAndReset(digest);
            return new(Convert.ToHexStringLower(digest));
        }

        protected override void Dispose(bool disposing)
        {
            if (!_disposed && disposing)
            {
                _disposed = true;
                _hash.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    private static async Task<string[]> CreateBundleAsync(TransferGit git, string bundle, GitTransferOptions options)
    {
        var exclusions = new List<string>();
        if (!options.SelfContained)
        {
            foreach (var id in options.DestinationBaseCommits.Distinct().Order(StringComparer.Ordinal))
            {
                GitArgGuard.RequireObjectId(id, nameof(options.DestinationBaseCommits));
                if ((await git.RunAsync(git.Store, "cat-file", "-e", id + "^{commit}")).ExitCode != 0)
                {
                    exclusions.Clear();
                    break;
                }
                exclusions.Add("^" + id);
            }
        }
        await git.OutputAsync(git.Store, ["bundle", "create", bundle, "--all", .. exclusions]);
        if (exclusions.Count > 0 && options.DestinationRepository is { } destination &&
            (!Directory.Exists(destination) || !Directory.EnumerateFileSystemEntries(destination).Any() ||
             (await git.RunAsync(destination, "bundle", "verify", bundle)).ExitCode != 0))
        {
            File.Delete(bundle);
            await git.OutputAsync(git.Store, "bundle", "create", bundle, "--all");
        }
        // Git records the actual revision walk boundary, which can differ from the exclusions.
        return ReadPrerequisites(bundle);
    }

    internal static string[] ReadPrerequisites(string bundle)
    {
        var ids = new List<string>();
        using var reader = File.OpenText(bundle);
        while (reader.ReadLine() is { Length: > 0 } line)
        {
            if (!line.StartsWith('-')) continue;
            var id = line[1..].Split(' ', 2)[0];
            GitArgGuard.RequireObjectId(id, nameof(bundle));
            ids.Add(id);
        }
        return ids.Order(StringComparer.Ordinal).ToArray();
    }
}
