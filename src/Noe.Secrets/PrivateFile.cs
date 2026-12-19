using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace Noe.Secrets;

/// <summary>Publish private files without exposing partially written data or relying on the process umask.</summary>
public static class PrivateFile
{
    public static FileStream Create(string path, FileMode mode = FileMode.CreateNew)
    {
        var options = new FileStreamOptions { Mode = mode, Access = FileAccess.Write, Share = FileShare.Read };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return new FileStream(path, options);
    }

    public static void Publish(string path, Action<Stream> write) => PublishCore(path, write, overwrite: true);

    public static bool TryCreate(string path, Action<Stream> write) => PublishCore(path, write, overwrite: false);

    private static bool PublishCore(string path, Action<Stream> write, bool overwrite)
    {
        var directory = Path.GetDirectoryName(path)!;
        if (!Directory.Exists(directory))
        {
            Directory.CreateDirectory(directory);
            SyncDirectory(Path.GetDirectoryName(directory)!);
        }
        var staging = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
        try
        {
            using (var file = Create(staging))
            {
                write(file);
                file.Flush(flushToDisk: true);
            }
            try { File.Move(staging, path, overwrite); }
            catch (IOException) when (!overwrite && File.Exists(path)) { return false; }
            SyncDirectory(directory);
            return true;
        }
        finally
        {
            File.Delete(staging);
        }
    }

    public static byte[] LoadOrCreateKey(string path, bool allowCreate)
    {
        if (allowCreate && !File.Exists(path))
        {
            var generated = RandomNumberGenerator.GetBytes(32);
            try
            {
                // Always read back the winning file if initializers raced.
                TryCreate(path, file => file.Write(generated));
            }
            finally { CryptographicOperations.ZeroMemory(generated); }
        }

        var bytes = File.ReadAllBytes(path);
        if (bytes.Length == 32)
            return bytes;
        CryptographicOperations.ZeroMemory(bytes);
        throw new CryptographicException("Invalid local key file.");
    }

    // A file flush alone does not order two renames across a power loss.
    public static void SyncDirectory(string directory)
    {
        if (OperatingSystem.IsWindows())
            return;
        using var handle = Open(directory, 0);
        if (handle.IsInvalid)
            throw new IOException("Cannot open private storage directory for synchronization.");
        RandomAccess.FlushToDisk(handle);
    }

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern SafeFileHandle Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
}
