using System.Globalization;
using Noe.Data.Internal;
using Noe.Primitives;

namespace Noe.Data.Journals;

internal static class JournalPathGuard
{
    private const int MaxThreadIdLength = 128;

    public const UnixFileMode OwnerOnlyFile = StorageFileSystem.OwnerOnlyFile;

    private static readonly Func<string, string, Exception> CreateAccessException =
        static (message, _) => new UnauthorizedAccessException(message);

    public static string ValidateThreadId(ThreadId threadId, string paramName = "threadId")
        => ValidateThreadId(threadId.Value, paramName);

    public static string ValidateThreadId(string? rawThreadId, string paramName = "rawThreadId")
    {
        if (string.IsNullOrWhiteSpace(rawThreadId))
            throw new ArgumentException("Thread identifier must not be empty.", paramName);

        if (rawThreadId.Length > MaxThreadIdLength)
            throw new ArgumentException($"Thread identifier exceeds maximum length of {MaxThreadIdLength}.", paramName);

        if (rawThreadId is "." or ".." ||
            rawThreadId[0] == '.' ||
            (OperatingSystem.IsWindows() && rawThreadId[^1] == '.') ||
            rawThreadId.Contains("..", StringComparison.Ordinal) ||
            rawThreadId.Contains('/') ||
            rawThreadId.Contains('\\') ||
            rawThreadId.Contains(':') ||
            rawThreadId.Contains('\0'))
        {
            throw new ArgumentException("Thread identifier contains forbidden path traversal or separator characters.", paramName);
        }

        foreach (char ch in rawThreadId)
        {
            bool allowed = ch is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') or (>= '0' and <= '9') or '-' or '_' or '.';
            if (!allowed)
                throw new ArgumentException("Thread identifier contains characters not allowed in journal paths.", paramName);
        }

        return rawThreadId;
    }

    // JSONL frames carry the generation but no thread ID. On a case-insensitive
    // volume the directory entry itself must therefore match the SQLite ID exactly.
    public static void EnsureThreadDirectoryIdentity(string root, string thread)
    {
        if (!Directory.Exists(Path.Combine(root, thread)))
            return;

        // Avoid scanning a large journals directory on case-sensitive filesystems.
        var alternate = thread.ToUpperInvariant();
        if (alternate == thread)
            alternate = thread.ToLowerInvariant();
        if (alternate == thread || !Directory.Exists(Path.Combine(root, alternate)))
            return;

        if (!Directory.EnumerateDirectories(root, thread).Any(path => Path.GetFileName(path) == thread))
            throw new InvalidDataException($"Journal directory does not match thread '{thread}' exactly.");
    }

    public static string ValidateGeneration(JournalGeneration generation, string paramName = "generation")
    {
        if (generation.Value <= 0)
            throw new ArgumentOutOfRangeException(paramName, generation.Value, "Journal generation must be positive.");

        return generation.Value.ToString(CultureInfo.InvariantCulture);
    }

    public static JournalGeneration ParseGenerationSegment(string? rawGeneration, string paramName = "rawGeneration")
    {
        if (string.IsNullOrWhiteSpace(rawGeneration))
            throw new ArgumentException("Journal generation must not be empty.", paramName);

        if (!JournalGeneration.TryParse(rawGeneration, out var generation) || generation.Value <= 0)
            throw new ArgumentException("Journal generation must be a positive integer without traversal characters.", paramName);

        return generation;
    }

    public static Sha256Digest ValidateDigest(Sha256Digest digest, string paramName = "digest")
    {
        if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out var parsed))
            throw new ArgumentException("A valid 64-character hexadecimal SHA-256 digest is required.", paramName);

        return parsed;
    }

    public static Sha256Digest ParseDigest(string? rawDigest, string paramName = "rawDigest")
    {
        if (string.IsNullOrWhiteSpace(rawDigest) ||
            rawDigest.Contains('/') ||
            rawDigest.Contains('\\') ||
            rawDigest.Contains("..", StringComparison.Ordinal) ||
            rawDigest.Contains('\0') ||
            !Sha256Digest.TryParse(rawDigest, out var parsed))
        {
            throw new ArgumentException("A valid 64-character hexadecimal SHA-256 digest is required.", paramName);
        }

        return parsed;
    }

    public static string ResolveSafeChildPath(string root, params string[] segments)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        var fullRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var current = fullRoot;

        foreach (var segment in segments)
        {
            if (string.IsNullOrWhiteSpace(segment) ||
                segment is "." or ".." ||
                segment.Contains('/') ||
                segment.Contains('\\') ||
                segment.Contains('\0') ||
                segment.Contains("..", StringComparison.Ordinal))
            {
                throw new UnauthorizedAccessException($"Path segment '{segment}' is not allowed.");
            }

            current = Path.Combine(current, segment);
        }

        EnsureNoEscapingSymlinks(fullRoot, current);
        return current;
    }

    public static void EnsureNoEscapingSymlinks(string root, string targetPath) =>
        StorageFileSystem.EnsureNoEscapingSymlinks(root, targetPath, CreateAccessException);

    public static void EnsurePrivateDirectory(string root, string targetDirectory) =>
        StorageFileSystem.EnsurePrivateDirectory(root, targetDirectory, CreateAccessException);

    public static FileStreamOptions CreateFileStreamOptions(
        FileMode mode,
        FileAccess access,
        FileShare share,
        FileOptions options = FileOptions.None) =>
        StorageFileSystem.CreateFileStreamOptions(mode, access, share, options);
}
