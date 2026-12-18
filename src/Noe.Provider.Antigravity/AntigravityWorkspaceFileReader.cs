using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using Noe.Provider.Antigravity.Protocol;

namespace Noe.Provider.Antigravity;

/// <summary>
/// Serves <c>fs/read_text_file</c> from one handle. On Linux and macOS (x64, arm64) the path is walked one component
/// at a time with <c>openat(O_NOFOLLOW)</c> from an opened workspace root, so no link is followed at any depth and no
/// component can be swapped between a check and the open (no TOCTOU). The leaf is opened <c>O_NONBLOCK</c> (a FIFO can
/// never block the read loop), must be a regular file by <c>fstat</c>/<c>statx</c> on that same handle, is
/// re-verified through <c>/proc/self/fd</c> on Linux, and at most <c>maxBytes + 1</c> bytes are read from it, so a
/// file growing after any size check is still refused.
/// </summary>
internal static class AntigravityWorkspaceFileReader
{
    private const int InitialBufferBytes = 64 * 1024;

    public static async Task<string> ReadAsync(string workspaceRoot, string fullPath, int maxBytes, CancellationToken ct)
    {
        var root = Path.TrimEndingDirectorySeparator(workspaceRoot);
        var relative = fullPath.Length > root.Length + 1 ? fullPath[(root.Length + 1)..] : string.Empty;
        var segments = relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length == 0 || segments.Any(static s => s is "." or ".." || s.Contains('\0')))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file needs a file below the session workspace.");

        using var handle = OperatingSystem.IsWindows() ? OpenWindows(root, fullPath, segments) : OpenUnix(root, segments);
        var bytes = await ReadBoundedAsync(handle, maxBytes, ct).ConfigureAwait(false);
        using var reader = new StreamReader(new MemoryStream(bytes.Buffer, 0, bytes.Length, writable: false), Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return await reader.ReadToEndAsync(ct).ConfigureAwait(false);
    }

    private static async Task<(byte[] Buffer, int Length)> ReadBoundedAsync(SafeFileHandle handle, int maxBytes, CancellationToken ct)
    {
        var limit = (long)Math.Max(0, maxBytes) + 1;
        var buffer = new byte[(int)Math.Min(limit, InitialBufferBytes)];
        long length = 0;
        while (length < limit)
        {
            if (length == buffer.Length)
                Array.Resize(ref buffer, (int)Math.Min(limit, (long)buffer.Length * 2));
            var read = await RandomAccess.ReadAsync(handle, buffer.AsMemory((int)length), length, ct).ConfigureAwait(false);
            if (read == 0)
                break;
            length += read;
        }

        if (length > maxBytes)
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "File exceeds the client read bound.");
        return (buffer, (int)length);
    }

    private static SafeFileHandle OpenUnix(string root, string[] segments)
    {
        var mac = OperatingSystem.IsMacOS();
        var architecture = RuntimeInformation.ProcessArchitecture;
        if ((!mac && !OperatingSystem.IsLinux()) || architecture is not (Architecture.X64 or Architecture.Arm64))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file is not supported on this platform.");

        var arm = architecture == Architecture.Arm64;
        int noFollow = mac ? 0x100 : arm ? 0x8000 : 0x20000;
        int directory = mac ? 0x100000 : arm ? 0x4000 : 0x10000;
        int nonBlock = mac ? 0x4 : 0x800;
        int closeOnExec = mac ? 0x1000000 : 0x80000;

        // The workspace root itself is trusted configuration and may be reached through a link (/tmp on macOS).
        var current = Wrap(Open(root, directory | closeOnExec), mac, root: true);
        try
        {
            var rootPath = OperatingSystem.IsLinux() ? PathOf(current) : null;
            for (var i = 0; i < segments.Length; i++)
            {
                var leaf = i == segments.Length - 1;
                var next = Wrap(OpenAt(current, segments[i], noFollow | closeOnExec | (leaf ? nonBlock : directory)), mac, root: false);
                current.Dispose();
                current = next;
            }

            if (!IsRegularFile(current, mac, arm))
                throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file only reads regular files.");

            // A directory renamed out of the workspace mid-walk would still resolve: confirm where the handle landed.
            if (OperatingSystem.IsLinux()
                && (rootPath is null || PathOf(current) is not { } opened
                    || !string.Equals(opened, string.Concat(Path.TrimEndingDirectorySeparator(rootPath), "/", string.Join('/', segments)), StringComparison.Ordinal)))
            {
                throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file is confined to the session workspace.");
            }

            return current;
        }
        catch
        {
            current.Dispose();
            throw;
        }
    }

    private static SafeFileHandle Wrap(int fd, bool mac, bool root)
    {
        if (fd >= 0)
            return new SafeFileHandle(fd, ownsHandle: true);

        var errno = Marshal.GetLastPInvokeError();
        const int ENOENT = 2;
        const int ENOTDIR = 20;
        int eloop = mac ? 62 : 40;
        if (errno == ENOENT)
            throw new AcpMethodException(AcpErrorCodes.ResourceNotFound, "File not found.");
        if (!root && (errno == eloop || errno == ENOTDIR))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file does not follow links.");
        throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file cannot open the file.");
    }

    private static bool IsRegularFile(SafeFileHandle handle, bool mac, bool arm)
    {
        var stat = new byte[256];
        int status;
        int modeOffset;
        if (mac)
        {
            // Darwin 64-bit-inode struct stat: st_dev (4) then st_mode (2).
            status = arm ? FStat(handle, stat) : FStatInode64(handle, stat);
            modeOffset = 4;
        }
        else
        {
            // struct statx has a fixed, architecture-independent layout: stx_mode is the u16 at offset 28.
            const int AT_EMPTY_PATH = 0x1000;
            const uint STATX_TYPE = 0x1;
            status = Statx(handle, string.Empty, AT_EMPTY_PATH, STATX_TYPE, stat);
            modeOffset = 28;
        }

        return status == 0 && (BitConverter.ToUInt16(stat, modeOffset) & 0xF000) == 0x8000;
    }

    private static string? PathOf(SafeFileHandle handle)
    {
        try
        {
            return new FileInfo($"/proc/self/fd/{handle.DangerousGetHandle()}").LinkTarget;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>Best effort on Windows (not a supported agy host): refuse reparse points on the path, then a bounded read.</summary>
    private static SafeFileHandle OpenWindows(string root, string fullPath, string[] segments)
    {
        var cursor = root;
        foreach (var segment in segments)
        {
            cursor = Path.Combine(cursor, segment);
            FileSystemInfo info = Directory.Exists(cursor) ? new DirectoryInfo(cursor) : new FileInfo(cursor);
            if (!info.Exists)
                throw new AcpMethodException(AcpErrorCodes.ResourceNotFound, "File not found.");
            if (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file does not follow links.");
        }

        if (Directory.Exists(fullPath))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file only reads regular files.");
        try
        {
            return File.OpenHandle(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }
        catch (FileNotFoundException)
        {
            throw new AcpMethodException(AcpErrorCodes.ResourceNotFound, "File not found.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file cannot open the file.");
        }
    }

    // open/openat are variadic; the mode argument is only read with O_CREAT/O_TMPFILE, which are never passed here.
    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "openat", SetLastError = true)]
    private static extern int OpenAt(SafeFileHandle directory, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags);

    [DllImport("libc", EntryPoint = "statx", SetLastError = true)]
    private static extern int Statx(SafeFileHandle handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags, uint mask, [Out] byte[] buffer);

    [DllImport("libc", EntryPoint = "fstat", SetLastError = true)]
    private static extern int FStat(SafeFileHandle handle, [Out] byte[] buffer);

    [DllImport("libc", EntryPoint = "fstat$INODE64", SetLastError = true)]
    private static extern int FStatInode64(SafeFileHandle handle, [Out] byte[] buffer);
}
