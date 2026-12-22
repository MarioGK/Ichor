using System.Buffers;
using System.Security.Cryptography;
using System.Text;

namespace Noe.Git.Worktrees;

/// <summary>Path helpers shared by worktree reservations, leases and checkpoints.</summary>
public static class WorktreePath
{
    private const int MaxLinkDepth = 40;
    private static readonly char[] Separators = [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar];

    /// <summary>
    /// Returns an absolute path with links resolved at every existing level and no trailing separator.
    /// Leases and locks key on this value, so two spellings of one directory share a key.
    /// </summary>
    public static string Canonicalize(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        if (path.Contains('\0'))
            throw new ArgumentException("Paths cannot contain NUL.", nameof(path));
        return CanonicalizeCore(Path.GetFullPath(path), 0);
    }

    private static string CanonicalizeCore(string full, int depth)
    {
        if (depth > MaxLinkDepth)
            throw new IOException("Too many levels of symbolic links.");
        var root = Path.GetPathRoot(full) ?? throw new ArgumentException("Expected a rooted path.", nameof(full));
        var current = root;
        var parts = full[root.Length..].Split(Separators, StringSplitOptions.RemoveEmptyEntries);
        for (var i = 0; i < parts.Length; i++)
        {
            var next = Path.Combine(current, parts[i]);
            var info = new FileInfo(next);
            if (info.LinkTarget is { } target)
            {
                // Relative link targets are relative to the directory that holds the link.
                var resolved = Path.GetFullPath(target, current);
                next = CanonicalizeCore(resolved, depth + 1);
            }
            current = next;
        }
        return current.Length > root.Length ? Path.TrimEndingDirectorySeparator(current) : current;
    }

    /// <summary>True when <paramref name="path"/> equals <paramref name="root"/> or lies below it. Both must be canonical.</summary>
    public static bool IsWithin(string root, string path) =>
        string.Equals(root, path, StringComparison.Ordinal) ||
        path.StartsWith(root.EndsWith(Path.DirectorySeparatorChar) ? root : root + Path.DirectorySeparatorChar,
            StringComparison.Ordinal);

    /// <summary>Requires a single, portable path segment such as a task ID or repository slug.</summary>
    public static string RequireSegment(string value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.Length > 128 || !char.IsAsciiLetterOrDigit(value[0]) ||
            value.AsSpan().ContainsAnyExcept("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") ||
            value.Contains("..", StringComparison.Ordinal) || value.EndsWith('.') ||
            value.EndsWith(".lock", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Expected a single path segment of letters, digits, '.', '_' or '-'.", paramName);
        return value;
    }

    internal static string LockFileName(string canonicalPath)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        int byteCount = Encoding.UTF8.GetByteCount(canonicalPath);
        if (byteCount <= 512)
        {
            Span<byte> utf8 = stackalloc byte[byteCount];
            Encoding.UTF8.GetBytes(canonicalPath, utf8);
            SHA256.HashData(utf8, hash);
        }
        else
        {
            byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
            try
            {
                int written = Encoding.UTF8.GetBytes(canonicalPath, rented);
                SHA256.HashData(rented.AsSpan(0, written), hash);
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }

        return Convert.ToHexStringLower(hash[..16]) + ".noe-lock";
    }
}
