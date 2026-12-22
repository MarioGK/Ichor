namespace Noe.Registry.Mcp;

/// <summary>
/// Secret redaction helpers ensuring URL query strings, credentials, and sensitive dictionaries
/// are never emitted to diagnostics or <c>ToString()</c>.
/// </summary>
public static class McpRedactionHelper
{
    public const string RedactedMarker = "[redacted]";

    private static readonly string[] LongSecretFlagNames =
    [
        "--token", "--api-key", "--apikey", "--secret", "--password", "--pass",
        "--auth", "--authorization", "--access-token", "--bearer", "--key"
    ];

    private static readonly string[] ShortSecretFlagNames =
    [
        "-p", "-t"
    ];

    public static bool IsSecretFlag(string arg)
    {
        foreach (var flag in LongSecretFlagNames)
        {
            if (arg.Equals(flag, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        foreach (var flag in ShortSecretFlagNames)
        {
            if (arg.Equals(flag, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    public static bool IsHeaderFlag(string arg)
        => arg.Equals("--header", StringComparison.OrdinalIgnoreCase) ||
           arg.Equals("-H", StringComparison.Ordinal);

    public static bool TryGetAttachedShortSecretFlag(string arg, out string flag, out string value)
    {
        if (arg.Length > 2 && arg[0] == '-' && (arg[1] is 'p' or 't') && arg[2] != '=')
        {
            flag = arg[..2];
            value = arg[2..];
            return true;
        }

        flag = string.Empty;
        value = string.Empty;
        return false;
    }

    public static string RedactHeaderArgument(string headerArgument)
    {
        if (string.IsNullOrEmpty(headerArgument))
        {
            return headerArgument;
        }

        int colon = headerArgument.IndexOf(':');
        if (colon > 0)
        {
            var name = headerArgument[..colon];
            var value = headerArgument[(colon + 1)..].Trim();
            return $"{name}: {RedactValue(name, value)}";
        }

        return McpSecretValidator.LooksLikeRawCredential(headerArgument) || McpSecretValidator.ContainsSecretTemplate(headerArgument)
            ? RedactedMarker
            : headerArgument;
    }

    public static bool IsSensitiveKey(string? key)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            return false;
        }

        var lower = key.Trim().ToLowerInvariant();
        return lower is "authorization" or "proxy-authorization" or "cookie" or "set-cookie"
            || lower.Contains("token", StringComparison.Ordinal)
            || lower.Contains("secret", StringComparison.Ordinal)
            || lower.Contains("password", StringComparison.Ordinal)
            || lower.Contains("credential", StringComparison.Ordinal)
            || lower.Contains("api-key", StringComparison.Ordinal)
            || lower.Contains("api_key", StringComparison.Ordinal)
            || lower.Contains("apikey", StringComparison.Ordinal)
            || lower.Contains("private-key", StringComparison.Ordinal)
            || lower.Contains("private_key", StringComparison.Ordinal)
            || lower.Contains("auth", StringComparison.Ordinal);
    }

    public static string RedactValue(string? key, string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return value ?? string.Empty;
        }

        if (McpSecretValidator.IsExactSecretReference(value))
        {
            return value;
        }

        if (IsSensitiveKey(key) || McpSecretValidator.LooksLikeRawCredential(value))
        {
            return RedactedMarker;
        }

        return value;
    }

    /// <summary>
    /// Strips query strings, fragments, and embedded userinfo from a URL so tokens never leak in logs or <c>ToString()</c>.
    /// </summary>
    public static string? StripQueryAndUserInfo(string? url)
    {
        if (string.IsNullOrEmpty(url))
        {
            return url;
        }

        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            int qIndex = url.IndexOfAny(['?', '#']);
            var stripped = qIndex >= 0 ? url[..qIndex] : url;

            int schemeEnd = stripped.IndexOf("://", StringComparison.Ordinal);
            int authorityStart = schemeEnd >= 0 ? schemeEnd + 3 : 0;
            int pathStart = stripped.IndexOf('/', authorityStart);
            int authorityEnd = pathStart >= 0 ? pathStart : stripped.Length;
            if (authorityEnd > authorityStart)
            {
                int atIndex = stripped.LastIndexOf('@', authorityEnd - 1, authorityEnd - authorityStart);
                if (atIndex >= authorityStart)
                {
                    stripped = string.Concat(stripped.AsSpan(0, authorityStart), stripped.AsSpan(atIndex + 1));
                }
            }

            return stripped;
        }

        var builder = new UriBuilder(uri)
        {
            UserName = string.Empty,
            Password = string.Empty,
            Query = string.Empty,
            Fragment = string.Empty
        };

        return builder.Uri.AbsoluteUri.TrimEnd('?', '#');
    }
}
