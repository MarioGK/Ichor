using System.Buffers;

namespace Noe.Providers.Claude.Transport;

/// <summary>
/// Validates every value placed in <see cref="System.Diagnostics.ProcessStartInfo.ArgumentList"/> for the Claude CLI.
/// No shell is involved, so the guard only has to stop option injection (a value that starts with <c>-</c>) and
/// control-character smuggling.
/// </summary>
public static class ClaudeArgumentGuard
{
    /// <summary>Longest accepted <c>--resume</c> identifier.</summary>
    public const int MaxSessionIdLength = 128;

    /// <summary>Longest accepted <c>--append-system-prompt</c> value (64 KiB of UTF-16).</summary>
    public const int MaxTextLength = 64 * 1024;

    private static readonly SearchValues<char> SessionIdChars =
        SearchValues.Create("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.");

    /// <summary>
    /// Validates a <c>--resume</c> session identifier: ASCII letters, digits, <c>-</c>, <c>_</c> and <c>.</c> only,
    /// never a leading <c>-</c> or <c>.</c>, no whitespace or control characters.
    /// </summary>
    public static string RequireSessionId(string? value, string paramName)
    {
        if (string.IsNullOrEmpty(value))
            throw new ArgumentException("Session ID is required.", paramName);
        if (value.Length > MaxSessionIdLength)
            throw new ArgumentException($"Session ID exceeds {MaxSessionIdLength} characters.", paramName);
        if (value[0] is '-' or '.')
            throw new ArgumentException("Session ID must not start with '-' or '.' (CLI option injection).", paramName);
        if (value.AsSpan().ContainsAnyExcept(SessionIdChars))
            throw new ArgumentException("Session ID contains whitespace, control or disallowed characters.", paramName);
        return value;
    }

    /// <summary>Validates a single-token flag value such as <c>--model</c>: no whitespace, controls or leading <c>-</c>.</summary>
    public static string RequireSafeToken(string? value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.StartsWith('-'))
            throw new ArgumentException("Argument must not start with '-' (CLI option injection).", paramName);
        foreach (char ch in value)
            if (char.IsWhiteSpace(ch) || char.IsControl(ch))
                throw new ArgumentException("Argument contains whitespace or control characters.", paramName);
        return value;
    }

    /// <summary>
    /// Validates free text passed as one argv element (for example <c>--append-system-prompt</c>). Tabs and newlines are
    /// allowed; NUL and other control characters, a leading <c>-</c> and oversize values are not.
    /// </summary>
    public static string RequireSafeText(string? value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.Length > MaxTextLength)
            throw new ArgumentException($"Argument exceeds {MaxTextLength} characters.", paramName);
        if (value.TrimStart().StartsWith('-'))
            throw new ArgumentException("Argument must not start with '-' (CLI option injection).", paramName);
        foreach (char ch in value)
            if (char.IsControl(ch) && ch is not ('\n' or '\r' or '\t'))
                throw new ArgumentException("Argument contains control characters.", paramName);
        return value;
    }

    /// <summary>Validates a path argument: no control characters and no leading <c>-</c>.</summary>
    public static string RequireSafePath(string? path, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, paramName);
        if (path.StartsWith('-'))
            throw new ArgumentException("Path must not start with '-' (CLI option injection).", paramName);
        foreach (char ch in path)
            if (char.IsControl(ch))
                throw new ArgumentException("Path contains control characters.", paramName);
        return path;
    }

    /// <summary>Validates a path that must be fully qualified (config directories, <c>--mcp-config</c>).</summary>
    public static string RequireAbsolutePath(string? path, string paramName)
    {
        RequireSafePath(path, paramName);
        if (!Path.IsPathFullyQualified(path!))
            throw new ArgumentException("Path must be absolute.", paramName);
        return path!;
    }

    /// <summary>Validates the CLI executable name or path.</summary>
    public static string RequireSafeBinary(string? binaryPath, string paramName = "binaryPath") =>
        RequireSafePath(binaryPath, paramName);

    /// <summary>Validates an explicitly supplied credential: printable ASCII, no whitespace, bounded length.</summary>
    public static string RequireCredential(string? value, string paramName)
    {
        if (string.IsNullOrEmpty(value))
            throw new ArgumentException("Credential must not be empty.", paramName);
        if (value.Length > 4096)
            throw new ArgumentException("Credential is too long.", paramName);
        foreach (char ch in value)
            if (ch is <= ' ' or > '~')
                throw new ArgumentException("Credential contains whitespace, control or non-ASCII characters.", paramName);
        return value;
    }
}
