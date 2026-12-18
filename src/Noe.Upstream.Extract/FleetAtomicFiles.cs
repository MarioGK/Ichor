// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

namespace Noe.Upstream.Extract;

/// <summary>
/// Writes files atomically via a sibling staging file flushed to disk before rename,
/// restricting directories (0700) and files (0600) to their owner on Unix platforms.
/// </summary>
public static class FleetAtomicFiles
{
    private const UnixFileMode OwnerOnlyDirectory =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    /// <summary>The Unix file mode restricting a file to its owner (0600).</summary>
    public const UnixFileMode OwnerOnlyFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;

    /// <summary>Creates a directory restricted to its owner on Unix platforms.</summary>
    public static void EnsurePrivateDirectory(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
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

    /// <summary>Atomically creates or replaces a file with <paramref name="bytes"/>.</summary>
    public static void WriteAtomically(string path, ReadOnlySpan<byte> bytes)
        => Publish(path, bytes, overwrite: true);

    /// <summary>Atomically creates a file unless it already exists.</summary>
    /// <returns><see langword="true"/> if created; <see langword="false"/> if the file already existed.</returns>
    public static bool TryWriteNew(string path, ReadOnlySpan<byte> bytes)
        => Publish(path, bytes, overwrite: false);

    /// <summary>Restricts an existing file to owner read/write (0600) on Unix platforms.</summary>
    public static void RestrictToOwner(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        if (!OperatingSystem.IsWindows() && File.GetUnixFileMode(path) != OwnerOnlyFile)
        {
            File.SetUnixFileMode(path, OwnerOnlyFile);
        }
    }

    private static bool Publish(string path, ReadOnlySpan<byte> bytes, bool overwrite)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var fullPath = Path.GetFullPath(path);
        var directory = Path.GetDirectoryName(fullPath)
            ?? throw new ArgumentException("A file path with a parent folder is required.", nameof(path));
        EnsurePrivateDirectory(directory);
        var stagingPath = Path.Combine(directory, $".{Path.GetFileName(fullPath)}.{Guid.NewGuid():N}.tmp");
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.None,
        };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = OwnerOnlyFile;
        }

        try
        {
            using (var stream = new FileStream(stagingPath, options))
            {
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }

            if (overwrite)
            {
                File.Move(stagingPath, fullPath, overwrite: true);
                return true;
            }

            try
            {
                File.Move(stagingPath, fullPath, overwrite: false);
                return true;
            }
            catch (IOException) when (File.Exists(fullPath))
            {
                return false;
            }
        }
        finally
        {
            if (File.Exists(stagingPath))
            {
                File.Delete(stagingPath);
            }
        }
    }
}
