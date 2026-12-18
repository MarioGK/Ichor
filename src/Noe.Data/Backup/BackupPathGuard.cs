using System.Buffers;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Noe.Primitives;

namespace Noe.Data.Backup;

internal static class BackupPathGuard
{
    private const int BufferSize = 81_920;

    private const UnixFileMode OwnerOnlyDirectory =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    public const UnixFileMode OwnerOnlyFile =
        UnixFileMode.UserRead | UnixFileMode.UserWrite;

    private static readonly string[] ForbiddenExactNames =
    [
        "vault.raw.key",
        "vault.master.key",
        "master.key",
        "master.key.raw",
        "keys.plaintext.json",
        "keys.raw.json",
        "keys.unwrapped.json"
    ];

    private static readonly string[] ForbiddenSuffixes =
    [
        ".plaintext",
        ".plaintext.json",
        ".plaintext.key",
        ".raw.key",
        ".master.key",
        ".unwrapped",
        ".unwrapped.json",
        ".unwrapped.key"
    ];

    public static string ValidateGenerationId(string generationId, string paramName = "generationId")
    {
        if (string.IsNullOrWhiteSpace(generationId))
            throw new ArgumentException("Backup generation identifier must not be empty.", paramName);

        if (generationId.Length > 128)
            throw new ArgumentException("Backup generation identifier exceeds maximum length of 128 characters.", paramName);

        if (generationId is "." or ".." ||
            generationId[0] == '.' ||
            generationId.Contains("..", StringComparison.Ordinal) ||
            generationId.Contains('/') ||
            generationId.Contains('\\') ||
            generationId.Contains(':') ||
            generationId.Contains('\0'))
        {
            throw new BackupSecurityException($"Backup generation identifier '{generationId}' contains forbidden path characters.", generationId);
        }

        foreach (char ch in generationId)
        {
            bool allowed = ch is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') or (>= '0' and <= '9') or '-' or '_';
            if (!allowed)
                throw new BackupSecurityException($"Backup generation identifier '{generationId}' contains unsupported characters.", generationId);
        }

        return generationId;
    }

    public static string ValidateManifestRelativePath(string relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
            throw new BackupSecurityException("Manifest relative path must not be empty.", relativePath);

        if (relativePath.Contains('\0') ||
            relativePath.Contains('\\') ||
            relativePath.Contains(':') ||
            relativePath.StartsWith('/') ||
            relativePath.EndsWith('/'))
        {
            throw new BackupSecurityException($"Manifest relative path '{relativePath}' contains forbidden characters or leading/trailing slashes.", relativePath);
        }

        var segments = relativePath.Split('/');
        foreach (var segment in segments)
        {
            if (string.IsNullOrEmpty(segment) || segment is "." or "..")
                throw new BackupSecurityException($"Manifest relative path '{relativePath}' contains traversal or empty segments.", relativePath);
        }

        return relativePath;
    }

    public static string NormalizeRelativePath(string rootDirectory, string fullPath)
    {
        var normalizedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDirectory));
        var normalizedPath = Path.GetFullPath(fullPath);
        var relative = Path.GetRelativePath(normalizedRoot, normalizedPath);
        if (Path.IsPathRooted(relative) ||
            relative == "." ||
            relative == ".." ||
            relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            relative.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal))
        {
            throw new BackupSecurityException($"Path '{fullPath}' escapes root directory '{normalizedRoot}'.", fullPath);
        }

        var unixRelative = relative.Replace('\\', '/');
        return ValidateManifestRelativePath(unixRelative);
    }

    public static string ResolveSafeChildPath(string rootDirectory, string relativeUnixPath)
    {
        var validated = ValidateManifestRelativePath(relativeUnixPath);
        var fullRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDirectory));
        var segments = validated.Split('/');

        var current = fullRoot;
        foreach (var segment in segments)
        {
            current = Path.Combine(current, segment);
        }

        EnsureNoEscapingSymlinks(fullRoot, current);
        return current;
    }

    public static bool IsForbiddenPlaintextKeyPath(string relativeOrFilePath)
    {
        if (string.IsNullOrWhiteSpace(relativeOrFilePath))
            return false;

        var normalized = relativeOrFilePath.Replace('\\', '/');
        var fileName = normalized.Split('/')[^1];
        var lowerName = fileName.ToLowerInvariant();

        foreach (var exact in ForbiddenExactNames)
        {
            if (string.Equals(lowerName, exact, StringComparison.Ordinal))
                return true;
        }

        foreach (var suffix in ForbiddenSuffixes)
        {
            if (lowerName.EndsWith(suffix, StringComparison.Ordinal))
                return true;
        }

        if (lowerName.Contains(".plaintext.", StringComparison.Ordinal) ||
            lowerName.Contains("plaintext", StringComparison.Ordinal) && lowerName.Contains("key", StringComparison.Ordinal))
        {
            return true;
        }

        return false;
    }

    /// <summary>
    /// True for a transient journal append marker (<c>*.pending</c> / <c>*.pending.tmp</c>, case-insensitive): crash-recovery
    /// scratch state of the journal writer, never part of a consistent backup and never restorable (R-REMESH4).
    /// </summary>
    public static bool IsTransientPendingMarkerPath(string relativeOrFilePath) =>
        relativeOrFilePath.EndsWith(".pending", StringComparison.OrdinalIgnoreCase) ||
        relativeOrFilePath.EndsWith(".pending.tmp", StringComparison.OrdinalIgnoreCase);

    public static void EnsureNotForbiddenPlaintextKey(string path)
    {
        if (IsForbiddenPlaintextKeyPath(path))
        {
            throw new BackupSecurityException(
                $"Refusing to process forbidden plaintext vault key material at '{path}'. Only wrapped vault key metadata may be backed up or restored.",
                path);
        }
    }

    /// <summary>
    /// True when <paramref name="path"/> itself is a symlink, junction or other reparse point. Never follows the link, so a
    /// dangling symlink (whose target does not exist) is detected too: <see cref="FileSystemInfo.LinkTarget"/> reads the
    /// link itself (<c>readlink(2)</c>), independent of whether its target exists, and returns <see langword="null"/>
    /// (never throws) for a path that does not exist at all.
    /// </summary>
    public static bool IsLink(string path)
    {
        FileSystemInfo entry = Directory.Exists(path) ? new DirectoryInfo(path) : new FileInfo(path);
        return entry.LinkTarget is not null || (entry.Exists && entry.Attributes.HasFlag(FileAttributes.ReparsePoint));
    }

    public static void RejectLink(string path)
    {
        if (IsLink(path))
        {
            throw new BackupSecurityException($"Refusing to follow symlink or reparse point at '{path}'.", path);
        }
    }

    /// <summary>Maximum symlinks followed while canonicalizing one path (Linux <c>MAXSYMLINKS</c>).</summary>
    private const int MaxSymlinkFollows = 40;

    /// <summary>
    /// Canonical absolute form of <paramref name="path"/>, resolved the way the kernel walks it: components are taken one
    /// at a time, every symlink/junction (<see cref="FileSystemInfo.LinkTarget"/>) is replaced by its target's own
    /// components, <c>.</c> is dropped and <c>..</c> steps up from the already-resolved (symlink-free) directory. A link
    /// target is never collapsed lexically (R-REDATA H1): <c>/r/a -&gt; /r/x/y/..</c> with <c>/r/x/y -&gt; /elsewhere/deep</c>
    /// resolves to <c>/elsewhere</c>, not <c>/r/x</c>. Components that do not exist are kept as written. Two paths name the
    /// same location exactly when their canonical forms are equal.
    /// </summary>
    /// <remarks>
    /// Only a relative <paramref name="path"/> itself is anchored at the current directory first; on Windows a
    /// drive-relative or rooted-but-unqualified path is completed with <see cref="Path.GetFullPath(string)"/>.
    /// </remarks>
    /// <exception cref="IOException">More than 40 symlinks had to be followed (a link loop).</exception>
    public static string ResolveCanonicalPath(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);

        string absolute = Path.IsPathFullyQualified(path)
            ? path
            : Path.IsPathRooted(path)
                ? Path.GetFullPath(path)
                : Path.Join(Directory.GetCurrentDirectory(), path);

        string root = Path.GetPathRoot(absolute)!;
        var resolved = new List<string>();

        // Components still to walk, next one on top.
        var pending = new Stack<string>();
        PushComponents(pending, absolute[root.Length..]);

        int follows = 0;
        while (pending.TryPop(out var component))
        {
            if (component == ".")
                continue;

            if (component == "..")
            {
                // `resolved` holds no symlink, so its lexical parent is its real parent. ".." at the root stays there.
                if (resolved.Count > 0)
                    resolved.RemoveAt(resolved.Count - 1);
                continue;
            }

            string next = Path.Join(Compose(root, resolved), component);
            FileSystemInfo info = Directory.Exists(next) ? new DirectoryInfo(next) : new FileInfo(next);
            string? linkTarget = info.LinkTarget;
            if (linkTarget is null)
            {
                resolved.Add(component);
                continue;
            }

            if (++follows > MaxSymlinkFollows)
                throw new IOException($"Too many levels of symbolic links while resolving '{path}'.");

            // Walk the target's own components next. An absolute target restarts at its root; a relative one continues
            // from the directory holding the link (`resolved`, which does not include the link itself).
            if (Path.IsPathRooted(linkTarget))
            {
                // Only a Windows rooted-but-unqualified target ("\dir", "C:dir") needs completing against the link's
                // directory; every POSIX absolute target is fully qualified and is walked component by component.
                string qualified = Path.IsPathFullyQualified(linkTarget)
                    ? linkTarget
                    : Path.GetFullPath(linkTarget, Compose(root, resolved));
                root = Path.GetPathRoot(qualified)!;
                resolved.Clear();
                PushComponents(pending, qualified[root.Length..]);
            }
            else
            {
                PushComponents(pending, linkTarget);
            }
        }

        return Path.TrimEndingDirectorySeparator(Compose(root, resolved));

        static void PushComponents(Stack<string> stack, string relative)
        {
            var parts = relative.Split(
                [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                StringSplitOptions.RemoveEmptyEntries);
            for (int i = parts.Length - 1; i >= 0; i--)
                stack.Push(parts[i]);
        }

        static string Compose(string root, List<string> components) =>
            components.Count == 0 ? root : Path.Join([root, .. components]);
    }

    /// <summary>
    /// True when canonical path <paramref name="candidate"/> equals <paramref name="root"/> or lies below it. Case-insensitive
    /// on Windows and macOS, whose default filesystems are.
    /// </summary>
    public static bool IsSameOrDescendant(string candidate, string root)
    {
        var comparison = PathComparison;
        var normalizedCandidate = Path.TrimEndingDirectorySeparator(candidate);
        var normalizedRoot = Path.TrimEndingDirectorySeparator(root);
        if (string.Equals(normalizedCandidate, normalizedRoot, comparison))
            return true;

        var rootWithSeparator = normalizedRoot.EndsWith(Path.DirectorySeparatorChar)
            ? normalizedRoot
            : normalizedRoot + Path.DirectorySeparatorChar;
        return normalizedCandidate.StartsWith(rootWithSeparator, comparison);
    }

    /// <summary>
    /// True when canonical paths <paramref name="left"/> and <paramref name="right"/> (see <see cref="ResolveCanonicalPath"/>)
    /// name the same location. Case-insensitive on Windows and macOS, whose default filesystems are.
    /// </summary>
    public static bool IsSamePath(string left, string right) =>
        string.Equals(Path.TrimEndingDirectorySeparator(left), Path.TrimEndingDirectorySeparator(right), PathComparison);

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;

    public static void EnsureNoEscapingSymlinks(string root, string targetPath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetPath);

        if (targetPath.Contains('\0'))
            throw new BackupSecurityException("Null byte in path is not allowed.", targetPath);

        var normalizedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var normalizedTarget = Path.TrimEndingDirectorySeparator(Path.GetFullPath(targetPath));

        var relative = Path.GetRelativePath(normalizedRoot, normalizedTarget);
        if (Path.IsPathRooted(relative) ||
            relative == ".." ||
            relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            relative.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal))
        {
            throw new BackupSecurityException($"Path '{targetPath}' escapes storage root '{normalizedRoot}'.", targetPath);
        }

        RejectLink(normalizedRoot);

        if (relative == ".")
            return;

        var current = normalizedRoot;
        foreach (var part in relative.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            if (part is "." or "..")
                throw new BackupSecurityException("Path traversal segment is not allowed.", targetPath);

            current = Path.Combine(current, part);
            RejectLink(current);
        }
    }

    public static void EnsurePrivateDirectory(string root, string targetDirectory)
    {
        var normalizedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var normalizedTarget = Path.TrimEndingDirectorySeparator(Path.GetFullPath(targetDirectory));

        EnsureNoEscapingSymlinks(normalizedRoot, normalizedTarget);
        CreatePrivateDirectoryCore(normalizedRoot);

        var relative = Path.GetRelativePath(normalizedRoot, normalizedTarget);
        if (relative == ".")
            return;

        var current = normalizedRoot;
        foreach (var part in relative.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            RejectLink(current);
            CreatePrivateDirectoryCore(current);
            RejectLink(current);
        }
    }

    public static void CreatePrivateDirectoryCore(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
            return;
        }

        Directory.CreateDirectory(path, OwnerOnlyDirectory);
        if (File.GetUnixFileMode(path) != OwnerOnlyDirectory)
        {
            File.SetUnixFileMode(path, OwnerOnlyDirectory);
        }
    }

    public static FileStreamOptions CreateFileStreamOptions(
        FileMode mode,
        FileAccess access,
        FileShare share,
        FileOptions options = FileOptions.None)
    {
        var streamOptions = new FileStreamOptions
        {
            Mode = mode,
            Access = access,
            Share = share,
            Options = options
        };

        if (!OperatingSystem.IsWindows() &&
            mode is FileMode.CreateNew or FileMode.Create or FileMode.OpenOrCreate or FileMode.Append)
        {
            streamOptions.UnixCreateMode = OwnerOnlyFile;
        }

        return streamOptions;
    }

    public static async ValueTask<(long SizeBytes, Sha256Digest Digest)> ComputeFileDigestAsync(
        string filePath,
        long? maxBytes = null,
        CancellationToken ct = default)
    {
        var readOptions = CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        var buffer = ArrayPool<byte>.Shared.Rent(BufferSize);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long total = 0;

            await using var stream = new FileStream(filePath, readOptions);
            if (maxBytes.HasValue && stream.Length < maxBytes.Value)
            {
                throw new IOException($"File '{filePath}' length ({stream.Length} bytes) is smaller than expected bound ({maxBytes.Value} bytes).");
            }

            long remaining = maxBytes ?? long.MaxValue;
            while (remaining > 0)
            {
                int toRead = (int)Math.Min(buffer.Length, remaining);
                int read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                hash.AppendData(buffer.AsSpan(0, read));
                total += read;
                if (maxBytes.HasValue)
                    remaining -= read;
            }

            return (total, new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset())));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    public static async ValueTask<(long SizeBytes, Sha256Digest Digest)> CopyFileBoundedAndHashAsync(
        string sourceFilePath,
        string destinationFilePath,
        long? exactByteCount,
        CancellationToken ct = default)
    {
        var readOptions = CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        var writeOptions = CreateFileStreamOptions(
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        var buffer = ArrayPool<byte>.Shared.Rent(BufferSize);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long total = 0;

            await using var source = new FileStream(sourceFilePath, readOptions);
            if (exactByteCount.HasValue && source.Length < exactByteCount.Value)
            {
                throw new IOException(
                    $"Source file '{sourceFilePath}' has length {source.Length} bytes, which is smaller than required committed byteEnd {exactByteCount.Value}.");
            }

            await using var destination = new FileStream(destinationFilePath, writeOptions);

            long remaining = exactByteCount ?? long.MaxValue;
            while (remaining > 0)
            {
                int toRead = (int)Math.Min(buffer.Length, remaining);
                int read = await source.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
                if (read == 0)
                {
                    if (exactByteCount.HasValue)
                    {
                        throw new EndOfStreamException(
                            $"Unexpected EOF while reading {exactByteCount.Value} bytes from '{sourceFilePath}' (read {total} bytes).");
                    }
                    break;
                }

                hash.AppendData(buffer.AsSpan(0, read));
                await destination.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                total += read;
                if (exactByteCount.HasValue)
                    remaining -= read;
            }

            destination.Flush(flushToDisk: true);
            return (total, new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset())));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    /// <summary>
    /// fsyncs <paramref name="directory"/> so the entries created, renamed or removed in it are durable: a flushed file or a
    /// completed <c>rename(2)</c> is not durable until its containing directory is synced. POSIX only (Linux, macOS,
    /// FreeBSD), mirroring <c>Noe.Compaction.Transfer.DirectorySync</c>; a no-op elsewhere.
    /// </summary>
    /// <exception cref="IOException">The directory could not be opened or synced.</exception>
    public static void FlushDirectory(string directory)
    {
        if (!(OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() || OperatingSystem.IsFreeBSD()))
            return;

        int fd = PosixOpen(directory, 0); // O_RDONLY
        if (fd < 0)
            throw DirectorySyncFailure(directory);
        try
        {
            if (PosixFsync(fd) != 0)
                throw DirectorySyncFailure(directory);
        }
        finally
        {
            _ = PosixClose(fd);
        }
    }

    /// <summary>
    /// <see cref="FlushDirectory"/> on every directory below <paramref name="root"/>, deepest first, then on
    /// <paramref name="root"/> itself. Symlinks are never followed.
    /// </summary>
    public static void FlushDirectoryTree(string root)
    {
        foreach (var directory in Directory.EnumerateDirectories(root))
        {
            if (!IsLink(directory))
                FlushDirectoryTree(directory);
        }

        FlushDirectory(root);
    }

    /// <summary>
    /// Copies <paramref name="sourceFile"/> to the new file <paramref name="destinationFile"/> (owner-only on Unix) and
    /// flushes it to disk before returning, unlike <see cref="File.Copy(string, string)"/>.
    /// </summary>
    public static void CopyFileDurable(string sourceFile, string destinationFile)
    {
        using var source = new FileStream(sourceFile, CreateFileStreamOptions(FileMode.Open, FileAccess.Read, FileShare.Read, FileOptions.SequentialScan));
        using var destination = new FileStream(destinationFile, CreateFileStreamOptions(FileMode.CreateNew, FileAccess.Write, FileShare.None, FileOptions.SequentialScan));
        source.CopyTo(destination, BufferSize);
        destination.Flush(flushToDisk: true);
    }

    /// <summary>Flushes the existing file <paramref name="path"/> to disk (<c>fsync</c>) without changing its contents.</summary>
    public static void FlushFile(string path)
    {
        using var stream = new FileStream(path, CreateFileStreamOptions(FileMode.Open, FileAccess.Write, FileShare.ReadWrite));
        stream.Flush(flushToDisk: true);
    }

    private static IOException DirectorySyncFailure(string directory) =>
        new($"Cannot fsync directory '{directory}'.", new Win32Exception(Marshal.GetLastPInvokeError()));

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int PosixOpen([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int PosixFsync(int fd);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int PosixClose(int fd);

    public static async ValueTask WriteAllBytesDurableAsync(
        string filePath,
        ReadOnlyMemory<byte> content,
        bool overwrite = false,
        CancellationToken ct = default)
    {
        var writeOptions = CreateFileStreamOptions(
            overwrite ? FileMode.Create : FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None,
            FileOptions.Asynchronous);

        await using var stream = new FileStream(filePath, writeOptions);
        await stream.WriteAsync(content, ct).ConfigureAwait(false);
        stream.Flush(flushToDisk: true);
    }
}
