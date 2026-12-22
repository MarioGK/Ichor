using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Noe.Data.Internal;

/// <summary>
/// Unified filesystem primitives shared across initialization, journals, CAS, backup, and restore:
/// POSIX + Windows directory fsync, owner-only file/directory permissions, symlink/reparse checks,
/// durable file writes/copies, and best-effort cleanup.
/// </summary>
internal static class StorageFileSystem
{
    public const int DefaultCopyBufferSize = 81_920;

    public const UnixFileMode OwnerOnlyDirectory =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    public const UnixFileMode OwnerOnlyFile =
        UnixFileMode.UserRead | UnixFileMode.UserWrite;

    /// <summary>
    /// True when <paramref name="path"/> itself is a symlink, junction, or other reparse point. Never follows the link,
    /// so dangling symlinks are detected too. Trims any trailing separator so POSIX <c>lstat</c>/<c>readlink</c> inspects
    /// the link itself rather than dereferencing it.
    /// </summary>
    public static bool IsLink(string path)
    {
        string normalized = Path.TrimEndingDirectorySeparator(path);
        FileSystemInfo entry = Directory.Exists(normalized) ? new DirectoryInfo(normalized) : new FileInfo(normalized);
        return entry.LinkTarget is not null || (entry.Exists && entry.Attributes.HasFlag(FileAttributes.ReparsePoint));
    }

    /// <summary>True when <paramref name="path"/> is an existing file or any symlink, whether or not its target exists.</summary>
    public static bool FileOrLinkExists(string path) => File.Exists(path) || new FileInfo(path).LinkTarget is not null;

    /// <summary>Unlinks a file or symlink (including directory symlinks/junctions on Windows) without following it.</summary>
    public static void UnlinkFileOrLink(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            var attrs = new DirectoryInfo(path).Attributes;
            if (attrs != (FileAttributes)(-1) && (attrs & FileAttributes.Directory) != 0)
            {
                Directory.Delete(path, recursive: false);
                return;
            }
        }

        File.Delete(path);
    }

    /// <summary>
    /// Verifies that <paramref name="targetPath"/> stays inside <paramref name="root"/> and that neither
    /// <paramref name="root"/> nor any path component along the way is a symlink or reparse point.
    /// </summary>
    public static void EnsureNoEscapingSymlinks(
        string root,
        string targetPath,
        Func<string, string, Exception> createException)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetPath);

        if (targetPath.Contains('\0'))
            throw createException("Null byte in path is not allowed.", targetPath);

        var normalizedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var normalizedTarget = Path.TrimEndingDirectorySeparator(Path.GetFullPath(targetPath));

        var relative = Path.GetRelativePath(normalizedRoot, normalizedTarget);
        if (Path.IsPathRooted(relative) ||
            relative == ".." ||
            relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            relative.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal))
        {
            throw createException($"Path '{targetPath}' escapes storage root '{normalizedRoot}'.", targetPath);
        }

        if (IsLink(normalizedRoot))
            throw createException($"Refusing to follow symlink or reparse point at '{normalizedRoot}'.", normalizedRoot);

        if (relative == ".")
            return;

        var current = normalizedRoot;
        foreach (var part in relative.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            if (part is "." or "..")
                throw createException("Path traversal segment is not allowed.", targetPath);

            current = Path.Combine(current, part);
            if (IsLink(current))
                throw createException($"Refusing to follow symlink or reparse point at '{current}'.", current);
        }
    }

    /// <summary>
    /// Creates <paramref name="targetDirectory"/> under <paramref name="root"/> with owner-only permissions on Unix,
    /// rejecting any symlink or traversal segment along the way.
    /// </summary>
    public static void EnsurePrivateDirectory(
        string root,
        string targetDirectory,
        Func<string, string, Exception> createException)
    {
        var normalizedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var normalizedTarget = Path.TrimEndingDirectorySeparator(Path.GetFullPath(targetDirectory));

        EnsureNoEscapingSymlinks(normalizedRoot, normalizedTarget, createException);
        CreatePrivateDirectory(normalizedRoot);

        var relative = Path.GetRelativePath(normalizedRoot, normalizedTarget);
        if (relative == ".")
            return;

        var current = normalizedRoot;
        foreach (var part in relative.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            if (IsLink(current))
                throw createException($"Refusing to follow symlink or reparse point at '{current}'.", current);
            CreatePrivateDirectory(current);
            if (IsLink(current))
                throw createException($"Refusing to follow symlink or reparse point at '{current}'.", current);
        }
    }

    /// <summary>Creates <paramref name="path"/> and enforces <c>0700</c> owner-only permissions on Unix.</summary>
    public static void CreatePrivateDirectory(string path)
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

    /// <summary>Creates <paramref name="directory"/> and flushes the parent of each newly created segment.</summary>
    public static void EnsureDirectoryDurable(string directory)
    {
        if (Directory.Exists(directory))
            return;

        var parentsToFlush = new List<string>();
        string? cursor = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        while (!string.IsNullOrEmpty(cursor) && !Directory.Exists(cursor))
        {
            string? parent = Path.GetDirectoryName(cursor);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, cursor, StringComparison.Ordinal))
                break;
            parentsToFlush.Add(parent);
            cursor = Path.TrimEndingDirectorySeparator(parent);
        }

        Directory.CreateDirectory(directory);
        foreach (string parent in parentsToFlush)
            FlushDirectory(parent);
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
            Options = options,
        };

        if (!OperatingSystem.IsWindows() &&
            mode is FileMode.CreateNew or FileMode.Create or FileMode.OpenOrCreate or FileMode.Append)
        {
            streamOptions.UnixCreateMode = OwnerOnlyFile;
        }

        return streamOptions;
    }

    /// <summary>
    /// Flushes <paramref name="directory"/> to disk so directory entries created, renamed, or removed inside it are durable
    /// across crashes (POSIX <c>open(O_RDONLY)</c> + <c>fsync</c>; Windows <c>CreateFileW(FILE_FLAG_BACKUP_SEMANTICS)</c> +
    /// <see cref="RandomAccess.FlushToDisk"/>).
    /// </summary>
    /// <exception cref="IOException">The directory could not be opened or synced.</exception>
    public static void FlushDirectory(string directory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(directory);

        if (OperatingSystem.IsWindows())
        {
            using var handle = CreateFileW(
                directory,
                0x40000000 /* GENERIC_WRITE */,
                FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero,
                FileMode.Open,
                0x02000000 /* FILE_FLAG_BACKUP_SEMANTICS */,
                IntPtr.Zero);
            if (handle.IsInvalid)
                throw DirectorySyncFailure(directory);
            RandomAccess.FlushToDisk(handle);
            return;
        }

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

    /// <summary>Flushes the parent directory of <paramref name="path"/>.</summary>
    public static void FlushParentDirectory(string path) =>
        FlushDirectory(Path.GetDirectoryName(path)!);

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

    /// <summary>Flushes the existing file <paramref name="path"/> to disk (<c>fsync</c>) without changing its contents.</summary>
    public static void FlushFile(string path, FileShare share = FileShare.ReadWrite)
    {
        using var stream = new FileStream(path, CreateFileStreamOptions(FileMode.Open, FileAccess.Write, share));
        stream.Flush(flushToDisk: true);
    }

    /// <summary>
    /// Copies <paramref name="sourceFile"/> to the new file <paramref name="destinationFile"/> (owner-only on Unix) and
    /// flushes it to disk before returning.
    /// </summary>
    public static void CopyFileDurable(string sourceFile, string destinationFile)
    {
        using var source = new FileStream(sourceFile, CreateFileStreamOptions(FileMode.Open, FileAccess.Read, FileShare.Read, FileOptions.SequentialScan));
        using var destination = new FileStream(destinationFile, CreateFileStreamOptions(FileMode.CreateNew, FileAccess.Write, FileShare.None, FileOptions.SequentialScan));
        source.CopyTo(destination, DefaultCopyBufferSize);
        destination.Flush(flushToDisk: true);
    }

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

    public static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort cleanup of staging or temporary directories.
        }
    }

    public static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path))
                File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort cleanup of temporary files.
        }
    }

    public static void TryDeleteEntry(string path)
    {
        try
        {
            if (IsLink(path))
                UnlinkFileOrLink(path);
            else if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
            else if (File.Exists(path))
                File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort rollback or cleanup of a file or directory entry.
        }
    }

    private static IOException DirectorySyncFailure(string directory) =>
        new($"Cannot fsync directory '{directory}'.", new Win32Exception(Marshal.GetLastPInvokeError()));

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int PosixOpen([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int PosixFsync(int fd);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int PosixClose(int fd);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string path,
        uint desiredAccess,
        FileShare shareMode,
        IntPtr securityAttributes,
        FileMode creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);
}
