using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Noe.Vpn;

internal static class NetBirdSetupKeyFile
{
    public static async Task<NetBirdCliResult> RunAsync(
        string setupKey, Func<string, Task<NetBirdCliResult>> run, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        string path = Path.Combine(Path.GetTempPath(), $"noe-netbird-{Guid.NewGuid():N}.key");
        var file = CreateOwnerOnly(path);
        try
        {
            using (file)
            {
                byte[] bytes = Encoding.UTF8.GetBytes(setupKey);
                try
                {
                    file.Write(bytes);
                    file.Flush();
                    return await run(path);
                }
                finally
                {
                    // Wipe through the original handle, even on cancellation or a failed CLI call.
                    CryptographicOperations.ZeroMemory(bytes);
                    file.Position = 0;
                    file.Write(bytes);
                    file.Flush(flushToDisk: true);
                }
            }
        }
        finally
        {
            File.Delete(path);
        }
    }

    private static FileStream CreateOwnerOnly(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            using var identity = WindowsIdentity.GetCurrent();
            var owner = identity.User ?? throw new InvalidOperationException("Cannot identify setup key file owner.");
            var security = new FileSecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            security.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl, AccessControlType.Allow));
            return new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.Read,
                bufferSize: 1, FileOptions.None, security);
        }

        return new FileStream(path, new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.Read,
            BufferSize = 1,
            UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
        });
    }
}
