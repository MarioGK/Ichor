using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Noe.Git.Worktrees;

/// <summary>Durability barriers for publishing a directory tree and its completion marker.</summary>
public class DirectorySync
{
    public static DirectorySync Default { get; } = new();

    /// <summary>Flush regular files before their directories. Symlinks are entries
    /// in the parent directory, never additional trees to traverse.</summary>
    public void SyncTree(string root, CancellationToken ct)
    {
        var directory = new DirectoryInfo(root);
        SyncContents(directory);
        if (directory.Parent != null) SyncAncestors(directory.Parent.FullName);

        void SyncContents(DirectoryInfo current)
        {
            ct.ThrowIfCancellationRequested();
            if (current.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Cannot sync a directory through a link.");
            foreach (var entry in current.EnumerateFileSystemInfos())
            {
                ct.ThrowIfCancellationRequested();
                if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                if (entry is DirectoryInfo child) SyncContents(child);
                else
                {
                    using var file = File.OpenHandle(entry.FullName, FileMode.Open,
                        OperatingSystem.IsWindows() ? FileAccess.Write : FileAccess.Read);
                    RandomAccess.FlushToDisk(file);
                }
            }
            SyncDirectory(current.FullName);
        }
    }

    // On recovery an existing ancestor may itself be the result of an interrupted mkdir.
    public void SyncAncestors(string directory)
    {
        for (var current = new DirectoryInfo(directory); current != null; current = current.Parent)
            SyncDirectory(current.FullName);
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
        if (!(OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() || OperatingSystem.IsFreeBSD())) return;
        int fd = Open(directory, 0); // O_RDONLY
        if (fd < 0) throw Failure(directory);
        try
        {
            if (Fsync(fd) != 0) throw Failure(directory);
        }
        finally { Close(fd); }
    }

    private static IOException Failure(string directory) =>
        new($"Cannot sync directory '{directory}'.", new Win32Exception(Marshal.GetLastPInvokeError()));

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int Fsync(int fd);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int Close(int fd);
}
