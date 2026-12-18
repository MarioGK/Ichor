using System.Formats.Tar;
using System.IO.Compression;
using System.Text;
using Noe.Git.Guards;

namespace Noe.Git.Transfer;

public sealed record TarLimits(long MaxTotalBytes = 1024L * 1024 * 1024, int MaxFiles = 100_000,
    long MaxFileBytes = 50L * 1024 * 1024, int MaxPathLength = 4096, int MaxCompressionRatio = 200)
{
    internal void Validate()
    {
        if (MaxTotalBytes < 0 || MaxFiles < 0 || MaxFileBytes < 0 || MaxPathLength < 1 || MaxCompressionRatio < 1)
            throw new ArgumentOutOfRangeException(nameof(TarLimits));
    }
}

/// <summary>Regular files and directories only. The caller holds exclusive access to the extraction root.</summary>
public static class HardenedTarArchive
{
    private const UnixFileMode PrivateDirMode =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
    private const UnixFileMode PrivateFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private const UnixFileMode ForbiddenModeBits =
        UnixFileMode.SetUser | UnixFileMode.SetGroup | UnixFileMode.StickyBit |
        UnixFileMode.GroupWrite | UnixFileMode.OtherWrite;
    private const UnixFileMode DefaultFileMode = (UnixFileMode)0x1a4; // 0644
    private const UnixFileMode ExecutableFileMode = (UnixFileMode)0x1ed; // 0755
    private static readonly string[] SecretSuffixes = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];

    internal static bool Confidential(string name) =>
        name.ToLowerInvariant() is ".env" or ".npmrc" or ".netrc" or "id_rsa" or "id_dsa" or "id_ecdsa" or "id_ed25519"
        || name.StartsWith(".env.", StringComparison.OrdinalIgnoreCase)
        || name.StartsWith("credentials", StringComparison.OrdinalIgnoreCase)
        || name.StartsWith("secrets", StringComparison.OrdinalIgnoreCase)
        || SecretSuffixes.Any(suffix => name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase));

    internal static bool SafePath(string path, int maxLength)
    {
        if (path.Length == 0 || Encoding.UTF8.GetByteCount(path) > maxLength ||
            path.IndexOfAny(['\0', '\\', ':', '\ufffd']) >= 0 || Path.IsPathRooted(path)) return false;
        foreach (var part in path.Split('/'))
        {
            if (part is "" or "." or ".." || part.EndsWith(' ') || part.EndsWith('.') ||
                part.Equals(".git", StringComparison.OrdinalIgnoreCase) ||
                part.Equals("git~1", StringComparison.OrdinalIgnoreCase)) return false;
        }
        return true;
    }

    private static void CheckEntry(string path, long size, TarLimits limits, ref long total, HashSet<string> names)
    {
        if (!SafePath(path, limits.MaxPathLength) || path.Split('/').Any(Confidential) ||
            !names.Add(path) || names.Count > limits.MaxFiles || size < 0 || size > limits.MaxFileBytes ||
            size > limits.MaxTotalBytes - total)
            throw new InvalidDataException("Unsafe tar entry, duplicate name or archive limit exceeded.");
        total += size;
    }

    public static void Create(Stream output, string sourceRoot, IEnumerable<string> files,
        TarLimits? limits = null, bool gzip = false, CancellationToken cancellationToken = default)
    {
        limits ??= new();
        limits.Validate();
        using var compressed = gzip ? new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true) : null;
        using var writer = new TarWriter(compressed ?? output, TarEntryFormat.Gnu, leaveOpen: true);
        var names = new HashSet<string>(StringComparer.Ordinal);
        long total = 0;
        foreach (var path in files.Order(StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!SafePath(path, limits.MaxPathLength)) throw new InvalidDataException("Unsafe source path.");
            SymlinkGuard.EnsureNoEscapingSymlinks(sourceRoot, path);
            var file = new FileInfo(Path.Combine(sourceRoot, path));
            CheckEntry(path, file.Length, limits, ref total, names);
            using var input = file.OpenRead();
            writer.WriteEntry(new GnuTarEntry(TarEntryType.RegularFile, path)
            {
                DataStream = input,
                Mode = OperatingSystem.IsWindows() ? DefaultFileMode : file.UnixFileMode & (UnixFileMode)0x1ff,
                ModificationTime = DateTimeOffset.UnixEpoch,
                AccessTime = DateTimeOffset.UnixEpoch,
                ChangeTime = DateTimeOffset.UnixEpoch
            });
        }
    }

    public static void Extract(Stream input, string destinationRoot, TarLimits? limits = null,
        bool gzip = false, CancellationToken cancellationToken = default)
    {
        limits ??= new();
        limits.Validate();
        var root = Path.GetFullPath(destinationRoot);
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(root)!, root);
        Directory.CreateDirectory(root);

        // Budget framing too, including padding, extended names and trailing data. Spool compressed
        // input before any writes so even a bomb made entirely of tar metadata is bounded.
        long budget = checked(limits.MaxTotalBytes + ((long)limits.MaxPathLength + 2048) * limits.MaxFiles + 10240);
        var tempDirs = new List<string>();
        try
        {
            using var buffered = input.CanSeek ? null : Buffer(input, budget, tempDirs, cancellationToken);
            var archive = buffered ?? input;
            using var inflated = gzip ? Inflate(archive, budget, limits.MaxCompressionRatio, tempDirs, cancellationToken) : null;
            archive = inflated ?? archive;
            if (archive.Length - archive.Position > budget) throw new InvalidDataException("Archive too large.");

            using var reader = new TarReader(archive, leaveOpen: true);
            var names = new HashSet<string>(StringComparer.Ordinal);
            long total = 0;
            long nextHeader = archive.Position;
            while (nextHeader < archive.Length)
            {
                cancellationToken.ThrowIfCancellationRequested();
                // Inspect wire headers at the 512-byte boundary without disturbing TarReader's own cursor.
                long readerPosition = archive.Position;
                archive.Position = nextHeader;
                long dataStart = CheckHeaders(archive, limits.MaxPathLength);
                archive.Position = readerPosition;

                var entry = reader.GetNextEntry();
                if (entry == null) break;
                bool directory = entry.EntryType == TarEntryType.Directory;
                if (!directory && entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile))
                    throw new InvalidDataException("Tar links and special files are forbidden.");
                string path = directory && entry.Name.EndsWith('/') ? entry.Name[..^1] : entry.Name;
                CheckEntry(path, entry.Length, limits, ref total, names);
                var target = Path.Combine(root, path);
                SymlinkGuard.EnsureNoEscapingSymlinks(root, target);
                if (directory)
                {
                    if (entry.Length != 0 || File.Exists(target)) throw new InvalidDataException("Invalid tar directory.");
                    Directory.CreateDirectory(target);
                    if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(target, ClampDirectoryMode(entry.Mode));
                    nextHeader = dataStart;
                    continue;
                }

                if (Path.Exists(target)) throw new InvalidDataException("Tar entry collides with an existing path.");
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                SymlinkGuard.EnsureNoEscapingSymlinks(root, target);
                var fileOptions = new FileStreamOptions
                {
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    Share = FileShare.None
                };
                if (!OperatingSystem.IsWindows()) fileOptions.UnixCreateMode = PrivateFileMode;
                using var output = new FileStream(target, fileOptions);
                entry.DataStream?.CopyTo(output);
                if (output.Position != entry.Length) throw new InvalidDataException("Truncated tar entry.");
                if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(output.SafeFileHandle, ClampFileMode(entry.Mode));
                output.Flush(flushToDisk: true);
                nextHeader = checked(dataStart + RoundUpToBlock(entry.Length));
            }
        }
        finally
        {
            foreach (var tempDir in tempDirs) TryDeleteDirectory(tempDir);
        }
    }

    private static long RoundUpToBlock(long length)
    {
        if (length < 0) throw new InvalidDataException("Negative tar entry length.");
        long remainder = length % 512;
        return remainder == 0 ? length : checked(length + (512 - remainder));
    }

    private static UnixFileMode ClampFileMode(UnixFileMode mode)
    {
        var masked = (mode & ~ForbiddenModeBits) | PrivateFileMode;
        var cap = (mode & UnixFileMode.UserExecute) != 0 ? ExecutableFileMode : DefaultFileMode;
        return masked & cap;
    }

    private static UnixFileMode ClampDirectoryMode(UnixFileMode mode) =>
        ((mode & ~ForbiddenModeBits) | PrivateDirMode) & ExecutableFileMode;

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static FileStream Inflate(Stream input, long budget, int ratio, List<string> tempDirs,
        CancellationToken token)
    {
        long length = input.Length - input.Position;
        using var gzip = new GZipStream(input, CompressionMode.Decompress, leaveOpen: true);
        return Buffer(gzip, length > budget / ratio ? budget : length * ratio, tempDirs, token);
    }

    private static FileStream Buffer(Stream source, long budget, List<string> tempDirs, CancellationToken token)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"noe-tar-{Guid.NewGuid():N}");
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(tempDir);
        else
            Directory.CreateDirectory(tempDir, PrivateDirMode);
        tempDirs.Add(tempDir);

        var fileOptions = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.ReadWrite,
            Share = FileShare.None,
            BufferSize = 81920,
            Options = FileOptions.DeleteOnClose
        };
        if (!OperatingSystem.IsWindows()) fileOptions.UnixCreateMode = PrivateFileMode;

        var file = new FileStream(Path.Combine(tempDir, Path.GetRandomFileName()), fileOptions);
        try
        {
            var bytes = new byte[81920];
            int count;
            while ((count = source.Read(bytes)) != 0)
            {
                token.ThrowIfCancellationRequested();
                if ((budget -= count) < 0) throw new InvalidDataException("Tar size or compression ratio exceeded.");
                file.Write(bytes, 0, count);
            }
            file.Position = 0;
            return file;
        }
        catch
        {
            file.Dispose();
            throw;
        }
    }

    // TarReader strips NUL padding and can allocate extended headers before exposing an entry.
    // Check these fields on the wire first. Accept at most one PAX or GNU name extension.
    private static long CheckHeaders(Stream archive, int maxPathLength)
    {
        var start = archive.Position;
        Span<byte> header = stackalloc byte[512];
        for (int i = 0; ; i++)
        {
            archive.ReadExactly(header);
            RejectEmbeddedNul(header[..100]);
            if (header.Slice(257, 6).SequenceEqual("ustar\0"u8)) RejectEmbeddedNul(header.Slice(345, 155));
            if (header[156] is 0 or (byte)'0' or (byte)'5') break;
            if (i != 0 || header[156] is not ((byte)'x' or (byte)'L'))
                throw new InvalidDataException("Unsupported tar entry type.");
            var size = Encoding.ASCII.GetString(header.Slice(124, 12)).Trim(' ', '\0');
            if (size.Length is 0 or > 11 || size.AsSpan().ContainsAnyExceptInRange('0', '7') ||
                Convert.ToInt64(size, 8) > (long)maxPathLength + 1024)
                throw new InvalidDataException("Unsafe tar metadata length.");
            var metadata = new byte[Convert.ToInt32(size, 8)];
            archive.ReadExactly(metadata);
            if (header[156] == 'x' && metadata.Contains((byte)0))
                throw new InvalidDataException("NUL in tar metadata.");
            RejectEmbeddedNul(metadata);
            archive.Position += (512 - metadata.Length % 512) % 512;
        }
        var dataStart = archive.Position;
        archive.Position = start;
        return dataStart;
    }

    private static void RejectEmbeddedNul(ReadOnlySpan<byte> field)
    {
        var nul = field.IndexOf((byte)0);
        if (nul >= 0 && field[nul..].ContainsAnyExcept((byte)0))
            throw new InvalidDataException("Embedded NUL in tar path.");
    }
}
