using System.Globalization;
using System.Text;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Drive;

/// <summary>
/// Strict validator for relative Drive paths and generator for visible CAS conflict-copy paths.
/// </summary>
public static class DrivePathValidator
{
    public const int MaxPathLength = 512;

    public static bool TryValidate(string? path, out string normalized, out NoeError? error)
    {
        normalized = string.Empty;
        error = null;

        if (string.IsNullOrWhiteSpace(path))
        {
            error = Fail("Drive path must not be empty.");
            return false;
        }

        if (path.Length > MaxPathLength)
        {
            error = Fail($"Drive path exceeds maximum length of {MaxPathLength} characters.");
            return false;
        }

        if (path.Contains('\0', StringComparison.Ordinal))
        {
            error = Fail("Drive path must not contain NUL bytes.");
            return false;
        }

        foreach (var ch in path)
        {
            if (char.IsControl(ch))
            {
                error = Fail("Drive path must not contain control characters.");
                return false;
            }
        }

        if (path.Contains('\\', StringComparison.Ordinal))
        {
            error = Fail("Drive path must use forward slashes ('/'), not backslashes.");
            return false;
        }

        if (path.StartsWith('/'))
        {
            error = Fail("Drive path must be relative (leading '/' is not allowed).");
            return false;
        }

        if (path.EndsWith('/'))
        {
            error = Fail("Drive path must not end with '/'.");
            return false;
        }

        // Reject Windows drive-letter prefixes such as "C:".
        if (path.Length >= 2 && char.IsAsciiLetter(path[0]) && path[1] == ':')
        {
            error = Fail("Drive path must be relative (drive prefix is not allowed).");
            return false;
        }

        var segments = path.Split('/');
        foreach (var segment in segments)
        {
            if (segment.Length == 0)
            {
                error = Fail("Drive path must not contain empty segments ('//').");
                return false;
            }

            if (segment is "." or "..")
            {
                error = Fail("Drive path must not contain '.' or '..' traversal segments.");
                return false;
            }
        }

        normalized = path;
        return true;
    }

    /// <summary>
    /// Builds a visible conflict-copy path following <c>&lt;stem&gt;.conflict-&lt;shortActor&gt;-v&lt;expected&gt;-&lt;ts&gt;&lt;ext&gt;</c>.
    /// </summary>
    public static string BuildConflictCopyPath(
        string originalPath,
        UserId actorUserId,
        long expectedVersion,
        DateTimeOffset timestampUtc,
        int disambiguator = 0)
    {
        var slashIndex = originalPath.LastIndexOf('/');
        var directory = slashIndex >= 0 ? originalPath[..(slashIndex + 1)] : string.Empty;
        var fileName = slashIndex >= 0 ? originalPath[(slashIndex + 1)..] : originalPath;

        var dotIndex = fileName.LastIndexOf('.');
        string stem;
        string extension;
        if (dotIndex > 0)
        {
            stem = fileName[..dotIndex];
            extension = fileName[dotIndex..];
        }
        else
        {
            stem = fileName;
            extension = string.Empty;
        }

        var shortActor = SanitizeShortActor(actorUserId.Value);
        var ts = timestampUtc.ToUniversalTime().ToString("yyyyMMdd'T'HHmmssfff'Z'", CultureInfo.InvariantCulture);
        var suffix = disambiguator > 0 ? $"-{disambiguator.ToString(CultureInfo.InvariantCulture)}" : string.Empty;

        var marker = $".conflict-{shortActor}-v{expectedVersion.ToString(CultureInfo.InvariantCulture)}-{ts}{suffix}";
        if (originalPath.Length + marker.Length <= MaxPathLength)
            return $"{directory}{stem}{marker}{extension}";

        // Hash the entire path to distinguish stems with the same retained prefix. Even the
        // directory or extension alone may consume the available space.
        var hash = Sha256Digest.Compute(originalPath).Value[..12];
        var available = MaxPathLength - marker.Length - hash.Length - 1;
        if (extension.Length >= available)
            extension = string.Empty;
        var keep = Math.Min(directory.Length + stem.Length, available - extension.Length);
        if (keep > 0 && char.IsHighSurrogate(originalPath[keep - 1]))
            keep--;
        return $"{originalPath[..keep]}-{hash}{marker}{extension}";
    }

    public static DriveDocumentKind InferKind(string normalizedPath)
    {
        var fileName = normalizedPath[(normalizedPath.LastIndexOf('/') + 1)..];
        return fileName switch
        {
            var n when string.Equals(n, "BOT.md", StringComparison.OrdinalIgnoreCase) => DriveDocumentKind.BotMd,
            var n when string.Equals(n, "TEAM.md", StringComparison.OrdinalIgnoreCase) => DriveDocumentKind.TeamMd,
            var n when string.Equals(n, "NOTES.md", StringComparison.OrdinalIgnoreCase) => DriveDocumentKind.NotesMd,
            var n when string.Equals(n, "DIGEST.md", StringComparison.OrdinalIgnoreCase) => DriveDocumentKind.DigestMd,
            var n when string.Equals(n, "AGENTS.md", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(n, "AGENTS.override.md", StringComparison.OrdinalIgnoreCase) => DriveDocumentKind.AgentsMd,
            _ => DriveDocumentKind.Page,
        };
    }

    private static string SanitizeShortActor(string actorValue)
    {
        var sb = new StringBuilder(capacity: 8);
        foreach (var ch in actorValue)
        {
            if (char.IsAsciiLetterOrDigit(ch))
                sb.Append(char.ToLowerInvariant(ch));
            else if (ch is '-' or '_')
                sb.Append(ch);

            if (sb.Length == 8)
                break;
        }

        return sb.Length == 0 ? "user" : sb.ToString();
    }

    private static NoeError Fail(string message) => new(NoeErrorCode.ValidationFailed, message);
}
