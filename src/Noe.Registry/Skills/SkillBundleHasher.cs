using System.Buffers;
using System.Buffers.Text;
using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Registry.Skills;

/// <summary>
/// Computes and verifies canonical SHA-256 digests over skill bundle directories.
/// Files are sorted ordinally by normalized relative path, <c>.git</c> and hidden OS junk are excluded,
/// and any symlink escaping the skill root (or dangling/cyclic) is rejected fail-closed.
/// </summary>
public sealed class SkillBundleHasher
{
    private static ReadOnlySpan<byte> BundleHashHeaderUtf8 => "noe-skill-bundle-v1\n"u8;
    private const int StreamBufferSize = 81920;
    private const int RecordStackBufferSize = 512;

    private static readonly StringComparison PathComparison =
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    private static readonly StringComparer PathComparer =
        OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    private static readonly HashSet<string> ExcludedDirectoryNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git",
        "__MACOSX",
        ".Spotlight-V100",
        ".Trashes",
        ".fseventsd",
        ".TemporaryItems"
    };

    private static readonly HashSet<string> ExcludedFileNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".DS_Store",
        "Thumbs.db",
        "desktop.ini",
        ".localized"
    };

    public static SkillBundleHasher Default { get; } = new();

    /// <summary>
    /// Computes the canonical SHA-256 digest over all non-excluded files in <paramref name="skillDirectory"/>.
    /// </summary>
    public async ValueTask<NoeResult<SkillBundleDigest>> ComputeDirectoryDigestAsync(
        string skillDirectory,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(skillDirectory);

        string fullRoot;
        try
        {
            fullRoot = Path.GetFullPath(skillDirectory);
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Invalid skill directory path '{skillDirectory}': {ex.Message}");
        }

        if (!Directory.Exists(fullRoot))
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.NotFound,
                $"Skill directory '{skillDirectory}' does not exist.");
        }

        string canonicalRoot;
        try
        {
            canonicalRoot = ResolveCanonicalPath(fullRoot);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Unable to resolve canonical path for skill directory '{skillDirectory}': {ex.Message}");
        }

        var canonicalRootWithSep = EnsureTrailingSeparator(canonicalRoot);
        var visitedDirs = new HashSet<string>(PathComparer) { canonicalRoot };
        var files = new List<(string RelativePath, string FullPath)>();

        var collectResult = CollectFiles(
            currentDir: canonicalRoot,
            relativePrefix: string.Empty,
            canonicalRoot: canonicalRoot,
            canonicalRootWithSep: canonicalRootWithSep,
            visitedDirs: visitedDirs,
            files: files,
            ct: ct);

        if (!collectResult.IsSuccess)
        {
            return NoeResult<SkillBundleDigest>.Failure(collectResult.Error);
        }

        if (files.Count == 0)
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Skill directory '{skillDirectory}' contains no hashable files.");
        }

        files.Sort(static (a, b) => string.CompareOrdinal(a.RelativePath, b.RelativePath));

        var entries = ImmutableArray.CreateBuilder<SkillBundleFileEntry>(files.Count);
        using var bundleHash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        bundleHash.AppendData(BundleHashHeaderUtf8);

        var buffer = ArrayPool<byte>.Shared.Rent(StreamBufferSize);
        try
        {
            foreach (var (relativePath, fullPath) in files)
            {
                ct.ThrowIfCancellationRequested();

                Sha256Digest fileDigest;
                long byteLength;
                try
                {
                    (fileDigest, byteLength) = await HashFileAsync(fullPath, buffer, ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    return NoeResult<SkillBundleDigest>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Failed to read skill file '{relativePath}': {ex.Message}");
                }

                entries.Add(new SkillBundleFileEntry(relativePath, fileDigest, byteLength));
                AppendFileRecord(bundleHash, relativePath, byteLength, fileDigest);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        Span<byte> finalHashBytes = stackalloc byte[SHA256.HashSizeInBytes];
        bundleHash.GetHashAndReset(finalHashBytes);
        var finalDigest = new Sha256Digest(Convert.ToHexStringLower(finalHashBytes));
        return NoeResult<SkillBundleDigest>.Success(new SkillBundleDigest(finalDigest, entries.MoveToImmutable()));
    }

    private static void AppendFileRecord(
        IncrementalHash bundleHash,
        string relativePath,
        long byteLength,
        Sha256Digest fileDigest)
    {
        // "file\0" (5) + path + "\0" (1) + Int64 digits (<= 20) + "\0" (1) + digest + "\n" (1)
        int maxBytes = 28
            + Encoding.UTF8.GetMaxByteCount(relativePath.Length)
            + Encoding.UTF8.GetMaxByteCount(fileDigest.Value.Length);

        byte[]? rented = null;
        Span<byte> buffer = maxBytes <= RecordStackBufferSize
            ? stackalloc byte[RecordStackBufferSize]
            : (rented = ArrayPool<byte>.Shared.Rent(maxBytes));

        try
        {
            int offset = 0;
            "file\0"u8.CopyTo(buffer[offset..]);
            offset += 5;

            offset += Encoding.UTF8.GetBytes(relativePath, buffer[offset..]);
            buffer[offset++] = 0;

            if (!Utf8Formatter.TryFormat(byteLength, buffer[offset..], out int lengthBytes))
            {
                throw new InvalidOperationException("Failed to format skill file byte length.");
            }

            offset += lengthBytes;
            buffer[offset++] = 0;

            offset += Encoding.UTF8.GetBytes(fileDigest.Value, buffer[offset..]);
            buffer[offset++] = (byte)'\n';

            bundleHash.AppendData(buffer[..offset]);
        }
        finally
        {
            if (rented is not null)
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }
    }

    /// <summary>
    /// Recomputes the directory digest and rejects any drift, tampering, missing files, or symlink escape fail-closed.
    /// </summary>
    public async ValueTask<NoeResult<SkillBundleDigest>> VerifyDirectoryDigestAsync(
        string skillDirectory,
        Sha256Digest expectedDigest,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(skillDirectory);

        if (string.IsNullOrEmpty(expectedDigest.Value))
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.ValidationFailed,
                "Expected skill SHA-256 digest is required.");
        }

        var computed = await ComputeDirectoryDigestAsync(skillDirectory, ct).ConfigureAwait(false);
        if (!computed.IsSuccess)
        {
            return computed;
        }

        if (!DigestsEqualFixedTime(expectedDigest.Value, computed.Value.Digest.Value))
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Skill bundle digest mismatch for '{skillDirectory}': expected '{expectedDigest.Value}', computed '{computed.Value.Digest.Value}'.");
        }

        return computed;
    }

    private static bool DigestsEqualFixedTime(string expected, string actual)
    {
        int expectedMax = Encoding.ASCII.GetMaxByteCount(expected.Length);
        int actualMax = Encoding.ASCII.GetMaxByteCount(actual.Length);

        byte[]? rentedExpected = null;
        byte[]? rentedActual = null;
        Span<byte> expectedSpan = expectedMax <= 128
            ? stackalloc byte[128]
            : (rentedExpected = ArrayPool<byte>.Shared.Rent(expectedMax));
        Span<byte> actualSpan = actualMax <= 128
            ? stackalloc byte[128]
            : (rentedActual = ArrayPool<byte>.Shared.Rent(actualMax));

        try
        {
            int expectedLen = Encoding.ASCII.GetBytes(expected, expectedSpan);
            int actualLen = Encoding.ASCII.GetBytes(actual, actualSpan);
            return CryptographicOperations.FixedTimeEquals(expectedSpan[..expectedLen], actualSpan[..actualLen]);
        }
        finally
        {
            if (rentedExpected is not null)
            {
                ArrayPool<byte>.Shared.Return(rentedExpected);
            }

            if (rentedActual is not null)
            {
                ArrayPool<byte>.Shared.Return(rentedActual);
            }
        }
    }

    private static NoeResult<bool> CollectFiles(
        string currentDir,
        string relativePrefix,
        string canonicalRoot,
        string canonicalRootWithSep,
        HashSet<string> visitedDirs,
        List<(string RelativePath, string FullPath)> files,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        FileSystemInfo[] entries;
        try
        {
            var dirInfo = new DirectoryInfo(currentDir);
            entries = dirInfo.GetFileSystemInfos();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Failed to enumerate skill directory '{currentDir}': {ex.Message}");
        }

        Array.Sort(entries, static (a, b) => string.CompareOrdinal(a.Name, b.Name));

        foreach (var entry in entries)
        {
            ct.ThrowIfCancellationRequested();

            var isDirectory = entry is DirectoryInfo;
            if (ShouldExclude(entry.Name, isDirectory))
            {
                continue;
            }

            var relativePath = relativePrefix.Length == 0
                ? entry.Name
                : string.Concat(relativePrefix, "/", entry.Name);

            var isSymlink = entry.LinkTarget is not null
                || entry.Attributes.HasFlag(FileAttributes.ReparsePoint);

            string resolvedPath;
            if (isSymlink)
            {
                FileSystemInfo? target;
                try
                {
                    target = entry.ResolveLinkTarget(returnFinalTarget: true);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Symlink '{relativePath}' could not be resolved: {ex.Message}");
                }

                if (target is null || !target.Exists)
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Symlink '{relativePath}' is dangling or unresolvable and is rejected.");
                }

                try
                {
                    resolvedPath = ResolveCanonicalPath(target.FullName);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Symlink '{relativePath}' canonical target could not be resolved: {ex.Message}");
                }

                if (!IsWithinRoot(resolvedPath, canonicalRoot, canonicalRootWithSep))
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Symlink '{relativePath}' escapes skill root '{canonicalRoot}'.");
                }

                isDirectory = Directory.Exists(resolvedPath);
            }
            else
            {
                resolvedPath = Path.GetFullPath(entry.FullName);
                if (!IsWithinRoot(resolvedPath, canonicalRoot, canonicalRootWithSep))
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Path '{relativePath}' escapes skill root '{canonicalRoot}'.");
                }
            }

            if (isDirectory)
            {
                if (!visitedDirs.Add(resolvedPath))
                {
                    return NoeResult<bool>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Directory cycle detected via '{relativePath}' inside skill bundle.");
                }

                var subResult = CollectFiles(
                    currentDir: resolvedPath,
                    relativePrefix: relativePath,
                    canonicalRoot: canonicalRoot,
                    canonicalRootWithSep: canonicalRootWithSep,
                    visitedDirs: visitedDirs,
                    files: files,
                    ct: ct);

                if (!subResult.IsSuccess)
                {
                    return subResult;
                }
            }
            else
            {
                files.Add((relativePath, resolvedPath));
            }
        }

        return NoeResult<bool>.Success(true);
    }

    private static bool ShouldExclude(string name, bool isDirectory)
    {
        if (isDirectory)
        {
            return ExcludedDirectoryNames.Contains(name);
        }

        if (ExcludedFileNames.Contains(name))
        {
            return true;
        }

        // macOS AppleDouble metadata sidecar files (._filename)
        return name.StartsWith("._", StringComparison.Ordinal);
    }

    private static async ValueTask<(Sha256Digest Digest, long ByteLength)> HashFileAsync(
        string fullPath,
        byte[] buffer,
        CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long totalBytes = 0;

        await using var stream = new FileStream(
            fullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            StreamBufferSize,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        while (true)
        {
            int read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }

            hash.AppendData(buffer, 0, read);
            totalBytes += read;
        }

        Span<byte> hashBytes = stackalloc byte[SHA256.HashSizeInBytes];
        hash.GetHashAndReset(hashBytes);
        return (new Sha256Digest(Convert.ToHexStringLower(hashBytes)), totalBytes);
    }

    private static string ResolveCanonicalPath(string path)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(root))
        {
            return full;
        }

        var remainder = full[root.Length..];
        var segments = remainder.Split(
            [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
            StringSplitOptions.RemoveEmptyEntries);

        var current = root;
        for (int i = 0; i < segments.Length; i++)
        {
            current = Path.Combine(current, segments[i]);
            FileSystemInfo? info = Directory.Exists(current)
                ? new DirectoryInfo(current)
                : File.Exists(current)
                    ? new FileInfo(current)
                    : null;

            if (info is not null && (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint)))
            {
                var target = info.ResolveLinkTarget(returnFinalTarget: true);
                if (target is not null)
                {
                    current = Path.GetFullPath(target.FullName);
                }
            }
        }

        return TrimTrailingSeparator(current);
    }

    private static string TrimTrailingSeparator(string path)
    {
        var root = Path.GetPathRoot(path);
        if (string.Equals(path, root, PathComparison))
        {
            return path;
        }

        return path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private static string EnsureTrailingSeparator(string path) =>
        path.EndsWith(Path.DirectorySeparatorChar) ? path : path + Path.DirectorySeparatorChar;

    private static bool IsWithinRoot(string candidatePath, string canonicalRoot, string canonicalRootWithSep)
    {
        var normalized = TrimTrailingSeparator(candidatePath);
        return normalized.Equals(canonicalRoot, PathComparison)
            || normalized.StartsWith(canonicalRootWithSep, PathComparison);
    }
}
