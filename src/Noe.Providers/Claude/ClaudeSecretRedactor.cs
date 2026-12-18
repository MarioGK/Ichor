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

    /// <summary>Removes credential-shaped substrings from free text and bounds its length.</summary>
    public static string Scrub(string? text, int maxChars = 512)
    {
        if (string.IsNullOrEmpty(text))
            return string.Empty;
        ArgumentOutOfRangeException.ThrowIfNegative(maxChars);
        // Redact before truncating, so a credential cut at the boundary cannot leave a readable prefix. The pre-bound
        // keeps regex work proportional to the output while leaving any cut far outside the returned window.
        int window = (int)Math.Min(text.Length, (long)maxChars * 2 + 1024);
        var scrubbed = CredentialPattern().Replace(window == text.Length ? text : text[..window], Redacted);
        return scrubbed.Length > maxChars ? scrubbed[..maxChars] + "…" : scrubbed;
    }

    [GeneratedRegex(
        @"(sk-ant-[A-Za-z0-9_\-]{8,}|sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abposr]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|(?i:bearer)\s+[A-Za-z0-9._\-]{16,})",
        RegexOptions.CultureInvariant)]
    private static partial Regex CredentialPattern();
}
