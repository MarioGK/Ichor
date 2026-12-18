// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

namespace Noe.Upstream.Extract;

/// <summary>
/// Safe repository URL checks and clone-root path resolution extracted from
/// <c>CodeAlta.Fleet.Moves.FleetRepositoryClone</c>.
/// </summary>
public static class FleetRepositoryPaths
{
    /// <summary>The maximum URL length accepted for repository cloning.</summary>
    public const int MaxUrlLength = 2048;

    /// <summary>
    /// Returns the clone directory <c>&lt;cloneRoot&gt;/&lt;repositoryKey&gt;</c> when <paramref name="url"/> is a
    /// network URL and <paramref name="repositoryKey"/> is a safe multi-segment key that stays within <paramref name="cloneRoot"/>.
    /// Returns <see langword="null"/> on invalid URLs, empty keys, or traversal segments.
    /// </summary>
    public static string? ResolveClonePath(string? cloneRoot, string? url, string? repositoryKey)
    {
        if (string.IsNullOrWhiteSpace(cloneRoot)
            || string.IsNullOrWhiteSpace(repositoryKey)
            || url is not { Length: > 0 and <= MaxUrlLength }
            || !IsNetworkUrl(url))
        {
            return null;
        }

        var segments = repositoryKey.Split('/');
        if (segments.Length < 2
            || segments.Any(static segment =>
                segment is "" or "." or ".."
                || segment.IndexOf('\0') >= 0
                || segment.Contains('\\', StringComparison.Ordinal)
                || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0))
        {
            return null;
        }

        var fullRoot = Path.GetFullPath(cloneRoot);
        var path = Path.GetFullPath(Path.Combine([fullRoot, .. segments]));
        return LiveToolPaths.IsSameOrDescendantPath(path, fullRoot) && !string.Equals(path, fullRoot, LiveToolPaths.DefaultPathComparison)
            ? path
            : null;
    }

    /// <summary>
    /// Returns whether <paramref name="url"/> is a network repository URL:
    /// <c>https</c>, <c>http</c>, <c>ssh</c>, <c>git</c>, or scp-like <c>user@host:owner/repo</c>.
    /// Local filesystem paths and <c>file://</c> URLs are rejected.
    /// </summary>
    public static bool IsNetworkUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url) || url.Length > MaxUrlLength)
        {
            return false;
        }

        if (Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            return uri.Scheme is "https" or "http" or "ssh" or "git"
                && !string.IsNullOrEmpty(uri.Host);
        }

        // scp-like form: user@host:owner/repo
        var colon = url.IndexOf(':', StringComparison.Ordinal);
        var at = url.IndexOf('@', StringComparison.Ordinal);
        return colon > 0
            && at > 0
            && at < colon
            && colon + 1 < url.Length
            && !url.Contains('\\', StringComparison.Ordinal)
            && !url.Any(char.IsWhiteSpace);
    }
}
