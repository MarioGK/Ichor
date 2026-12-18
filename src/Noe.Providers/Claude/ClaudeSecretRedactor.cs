using System.Text.RegularExpressions;

namespace Noe.Providers.Claude;

/// <summary>Redaction helpers for anything that might surface a credential in diagnostics or <c>ToString()</c>.</summary>
public static partial class ClaudeSecretRedactor
{
    public const string Redacted = "[redacted]";

    /// <summary>Describes whether a secret is set without revealing any of it.</summary>
    public static string Describe(string? secret) => string.IsNullOrEmpty(secret) ? "(unset)" : Redacted;

    /// <summary>True when an environment variable name looks like it carries a credential.</summary>
    public static bool IsSecretName(string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        var upper = name.ToUpperInvariant();
        return upper.Contains("KEY", StringComparison.Ordinal)
            || upper.Contains("TOKEN", StringComparison.Ordinal)
            || upper.Contains("SECRET", StringComparison.Ordinal)
            || upper.Contains("PASSWORD", StringComparison.Ordinal)
            || upper.Contains("PASSWD", StringComparison.Ordinal)
            || upper.Contains("CREDENTIAL", StringComparison.Ordinal)
            || upper.Contains("AUTH", StringComparison.Ordinal)
            || upper.Contains("COOKIE", StringComparison.Ordinal)
            || upper.Contains("SESSION", StringComparison.Ordinal);
    }

    /// <summary>
    /// Removes credential-shaped substrings from free text and bounds its length. Covers known token shapes, any
    /// <c>Bearer &lt;token&gt;</c>, <c>Authorization:</c> and <c>x-api-key:</c> headers, URL user-info
    /// (<c>scheme://user:pass@</c>, including an empty user), and key/value or JSON pairs whose key names a credential
    /// (<c>api_key</c>, <c>token</c>, <c>password</c>, <c>client_secret</c>, <c>private_key</c>, …). Key names are kept.
    /// </summary>
    public static string Scrub(string? text, int maxChars = 512)
    {
        if (string.IsNullOrEmpty(text))
            return string.Empty;
        ArgumentOutOfRangeException.ThrowIfNegative(maxChars);
        // Redact before truncating, so a credential cut at the boundary cannot leave a readable prefix. The pre-bound
        // keeps regex work proportional to the output while leaving any cut far outside the returned window.
        int window = (int)Math.Min(text.Length, (long)maxChars * 2 + 1024);
        var scrubbed = CredentialPattern().Replace(window == text.Length ? text : text[..window], static match =>
            match.Groups["keep"].Success ? match.Groups["keep"].Value + Redacted + match.Groups["at"].Value : Redacted);
        return scrubbed.Length > maxChars ? scrubbed[..maxChars] + "…" : scrubbed;
    }

    // Alternatives, in order: URL user-info; Authorization header (any scheme); key/value or JSON pairs whose key names a
    // credential (the key is kept); known token shapes; any bearer token. "token" only matches as a whole word, so
    // usage fields such as "input_tokens" or "max_tokens" are left alone.
    [GeneratedRegex(
        @"(?<keep>\b[A-Za-z][A-Za-z0-9+.\-]*://)[^\s/@:""']*:[^\s/@""']*(?<at>@)"
        + @"|(?<keep>(?i:\bproxy-authorization|\bauthorization)[""']?\s*[:=]\s*[""']?)(?:[A-Za-z][A-Za-z0-9\-]*\s+)?[^\s""',;]+"
        + @"|(?<keep>\b(?:[A-Za-z0-9]+[_\-])*(?i:x-api-key|api[_\-]?key|apikey|access[_\-]?key|account[_\-]?key|private[_\-]?key|secret[_\-]?key|client[_\-]?secret|secret|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|auth[_\-]?token|session[_\-]?token|token|password|passwd|pwd|credentials?)\b[""']?\s*[:=]\s*)"
        + @"(?:""(?:[^""\\]|\\.)*""|'[^']*'|[^\s""',;&}\]]+)"
        + @"|sk-ant-[A-Za-z0-9_\-]{8,}|sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}"
        + @"|xox[abposr]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"
        + @"|(?i:\bbearer)\s+[^\s""'\\,;]+",
        RegexOptions.CultureInvariant)]
    private static partial Regex CredentialPattern();
}
