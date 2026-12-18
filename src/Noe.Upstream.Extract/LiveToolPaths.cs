// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Diagnostics.CodeAnalysis;

namespace Noe.Upstream.Extract;

/// <summary>
/// Safe path normalization, containment checks, and line-ending normalization utilities extracted from
/// CodeAlta's LiveTool surface.
/// </summary>
public static class LiveToolPaths
{
    /// <summary>Default path comparison for the current operating system.</summary>
    public static StringComparison DefaultPathComparison =>
        OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

    /// <summary>Normalizes optional text by trimming whitespace and turning empty/blank values into <see langword="null"/>.</summary>
    public static string? NormalizeOptionalText(string? value)
        => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    /// <summary>Normalizes CRLF and CR line endings to LF and trims trailing newlines.</summary>
    public static string NormalizeLineEndings(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        return value.Replace("\r\n", "\n", StringComparison.Ordinal)
            .Replace('\r', '\n')
            .TrimEnd('\n');
    }

    /// <summary>Returns whether <paramref name="value"/> looks like a filesystem path rather than a bare slug or id.</summary>
    public static bool LooksLikePath(string? value)
        => !string.IsNullOrEmpty(value) && (
            Path.IsPathRooted(value)
            || value.Contains(Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || value.Contains(Path.AltDirectorySeparatorChar, StringComparison.Ordinal)
            || value is "." or ".."
            || value.StartsWith('.'));

    /// <summary>
    /// Canonicalizes a path by stripping Windows extended-length prefixes (<c>\\?\</c>, <c>\\?\UNC\</c>),
    /// calling <see cref="Path.GetFullPath(string)"/>, and trimming trailing separators while preserving the filesystem root.
    /// </summary>
    public static string NormalizePath(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var trimmed = path.Trim();
        if (trimmed.IndexOf('\0') >= 0)
        {
            throw new ArgumentException("Path cannot contain null characters.", nameof(path));
        }

        if (trimmed.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = @"\\" + trimmed[8..];
        }
        else if (trimmed.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = trimmed[4..];
        }

        var full = Path.GetFullPath(trimmed);
        var root = Path.GetPathRoot(full);
        if (!string.IsNullOrEmpty(root) && string.Equals(full, root, DefaultPathComparison))
        {
            return full;
        }

        var stripped = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return string.IsNullOrEmpty(stripped) ? full : stripped;
    }

    /// <summary>Resolves <paramref name="path"/> against <paramref name="basePath"/> (or current directory) and canonicalizes it.</summary>
    public static string ResolvePath(string path, string? basePath = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var effectiveBase = string.IsNullOrWhiteSpace(basePath) ? Environment.CurrentDirectory : basePath;
        return Path.IsPathRooted(path)
            ? NormalizePath(path)
            : NormalizePath(Path.Combine(effectiveBase, path));
    }

    /// <summary>
    /// Returns whether <paramref name="path"/> is equal to or a strict descendant of <paramref name="root"/>
    /// on a directory-separator boundary (so <c>/repo-other</c> is never matched by <c>/repo</c>).
    /// </summary>
    public static bool IsSameOrDescendantPath(string path, string root, StringComparison? comparison = null)
    {
        if (string.IsNullOrWhiteSpace(path) || string.IsNullOrWhiteSpace(root))
        {
            return false;
        }

        if (path.IndexOf('\0') >= 0 || root.IndexOf('\0') >= 0)
        {
            return false;
        }

        var cmp = comparison ?? DefaultPathComparison;
        var normalizedPath = NormalizePath(path);
        var normalizedRoot = NormalizePath(root);
        if (string.Equals(normalizedPath, normalizedRoot, cmp))
        {
            return true;
        }

        var prefix = normalizedRoot.EndsWith(Path.DirectorySeparatorChar)
            || normalizedRoot.EndsWith(Path.AltDirectorySeparatorChar)
            ? normalizedRoot
            : normalizedRoot + Path.DirectorySeparatorChar;
        return normalizedPath.StartsWith(prefix, cmp);
    }

    /// <summary>
    /// Safely resolves a relative path under <paramref name="root"/>, rejecting rooted paths,
    /// null characters, and any <c>..</c> traversal that escapes <paramref name="root"/>.
    /// </summary>
    public static bool TryResolveSafeRelativePath(
        string? root,
        string? relativePath,
        [NotNullWhen(true)] out string? fullPath)
    {
        fullPath = null;
        if (string.IsNullOrWhiteSpace(root) || string.IsNullOrWhiteSpace(relativePath))
        {
            return false;
        }

        if (root.IndexOf('\0') >= 0 || relativePath.IndexOf('\0') >= 0)
        {
            return false;
        }

        var trimmed = relativePath.Trim();
        if (Path.IsPathRooted(trimmed)
            || trimmed.StartsWith('\\')
            || trimmed.StartsWith('/'))
        {
            return false;
        }

        string normalizedRoot;
        string candidate;
        try
        {
            normalizedRoot = NormalizePath(root);
            var platformRelative = trimmed.Replace('\\', Path.DirectorySeparatorChar)
                .Replace('/', Path.DirectorySeparatorChar);
            candidate = NormalizePath(Path.Combine(normalizedRoot, platformRelative));
        }
        catch (ArgumentException)
        {
            return false;
        }

        if (!IsSameOrDescendantPath(candidate, normalizedRoot))
        {
            return false;
        }

        fullPath = candidate;
        return true;
    }
}
