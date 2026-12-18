using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Noe.Git.Worktrees;

/// <summary>Durability barriers for publishing a directory tree and its completion marker.</summary>
public class DirectorySync
{
    public static DirectorySync Default { get; } = new();
    private readonly string? _stopAtDirectory;

    public DirectorySync() { }

    /// <summary>Flush through this existing, durable workspace ancestor, inclusive.
    /// Its own entry in the parent must already be durable.</summary>
    public DirectorySync(string stopAtDirectory) =>
        _stopAtDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(stopAtDirectory));

    /// <summary>Flush regular files before their directories. Symlinks are entries
    /// in the parent directory, never additional trees to traverse.</summary>
    public void SyncTree(string root, CancellationToken ct)
    {
        var directory = new DirectoryInfo(root);
        SyncContents(directory);
        SyncAncestors(directory.FullName);

        void SyncContents(DirectoryInfo current)
        {
            ct.ThrowIfCancellationRequested();
            if (current.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Cannot sync a directory through a link.");
            foreach (var entry in current.EnumerateFileSystemInfos())
            {
                ct.ThrowIfCancellationRequested();
                if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                if (entry is DirectoryInfo child)
                {
                    SyncContents(child);
                    SyncDirectory(child.FullName);
                }
                else
                {
                    using var file = File.OpenHandle(entry.FullName, FileMode.Open,
                        OperatingSystem.IsWindows() ? FileAccess.Write : FileAccess.Read);
                    RandomAccess.FlushToDisk(file);
                }
            }
        }
    }

    // On recovery an existing ancestor may itself be the result of an interrupted mkdir.
    public void SyncAncestors(string directory)
    {
        var target = new DirectoryInfo(directory);
        var windows = OperatingSystem.IsWindows();
        var comparison = windows ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (_stopAtDirectory != null)
        {
            var relative = Path.GetRelativePath(_stopAtDirectory, target.FullName);
            if (Path.IsPathRooted(relative) || relative == ".." || relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal))
                throw new ArgumentException("Directory is outside the configured sync boundary.", nameof(directory));
        }
        // A user's profile already exists independently of the workspace.
        // Ordinary Windows accounts often cannot flush its parent or the drive root.
        var boundary = _stopAtDirectory ?? (windows ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) : null);
        for (var current = target; current != null; current = current.Parent)
        {
            try { SyncDirectory(current.FullName); }
            catch (IOException e) when (windows && _stopAtDirectory == null && current != target &&
                current.Parent == null && e.InnerException is Win32Exception { NativeErrorCode: 5 }) // ERROR_ACCESS_DENIED
            {
                return;
            }
            if (string.Equals(Path.TrimEndingDirectorySeparator(current.FullName), boundary, comparison)) return;
        }
    }

    public void Publish(string path, Action<Stream> write)
    {
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                write(stream);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, path, overwrite: true);
        }
        finally { File.Delete(temporary); }
        SyncDirectory(Path.GetDirectoryName(path)!);
    }

    // A flushed file does not make the rename durable. Sync its containing directory too.
    public virtual void SyncDirectory(string directory)
    {
        if (OperatingSystem.IsWindows())
        {
            const uint GenericWrite = 0x40000000;
            const uint FileFlagBackupSemantics = 0x02000000;
            using var handle = CreateFileW(directory, GenericWrite, FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero, FileMode.Open, FileFlagBackupSemantics, IntPtr.Zero);
            if (handle.IsInvalid || !FlushFileBuffers(handle))
                throw Failure(directory, Marshal.GetLastWin32Error());
            return;
        }
        if (!(OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() || OperatingSystem.IsFreeBSD()))
            throw new PlatformNotSupportedException("Directory synchronization is unavailable on this platform.");
        int fd = Open(directory, 0); // O_RDONLY
        if (fd < 0) throw Failure(directory);
        try
        {
            if (Fsync(fd) != 0) throw Failure(directory);
        }
        finally { Close(fd); }
    }

    private static IOException Failure(string directory, int? error = null) =>
        new($"Cannot sync directory '{directory}'.", new Win32Exception(error ?? Marshal.GetLastPInvokeError()));

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint desiredAccess, FileShare shareMode,
        IntPtr securityAttributes, FileMode creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlushFileBuffers(SafeFileHandle handle);

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int Fsync(int fd);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int Close(int fd);
}
