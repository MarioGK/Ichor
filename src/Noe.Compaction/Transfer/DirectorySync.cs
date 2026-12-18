using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Noe.Compaction.Transfer;

internal static class DirectorySync
{
    // A flushed file does not make the rename durable. Sync its containing directory too.
    public static void Flush(string directory)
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
        new($"Cannot sync transfer directory '{directory}'.", new Win32Exception(Marshal.GetLastPInvokeError()));

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int Fsync(int fd);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int Close(int fd);
}
