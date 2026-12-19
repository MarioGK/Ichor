using System.Text.RegularExpressions;

namespace Noe.Web.Blazor.State.Persistence;

/// <summary>
/// Pattern-based guard for UI state written to disk. Drafts that look like they hold a credential are not stored
/// at all (a redacted draft restored later would silently corrupt what the user typed); cached transcript text is
/// redacted. Vault-known secret values are additionally masked by the host's secret redactor when one is registered.
/// </summary>
public static partial class NoeUiSecretFilter
{
    public const string Mask = "[redacted]";

    [GeneratedRegex(
        """
        -----BEGIN[\x20A-Z]*PRIVATE\x20KEY-----[\s\S]*?(?:-----END[\x20A-Z]*PRIVATE\x20KEY-----|$)
        |\b(?:sk|rk|pk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{20,}
        |\bgh[pousr]_[A-Za-z0-9]{20,}
        |\bgithub_pat_[A-Za-z0-9_]{20,}
        |\bglpat-[A-Za-z0-9_\-]{20,}
        |\bA(?:KIA|SIA)[0-9A-Z]{16}\b
        |\bxox[abprs]-[A-Za-z0-9\-]{10,}
        |\bAIza[0-9A-Za-z_\-]{35}
        |\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}
        |(?i:\bbearer\s+)[A-Za-z0-9._~+/=\-]{20,}
        |(?i:\b(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b["']?\s*[:=]\s*["']?)[^\s"']{6,}
        |(?i:\b[a-z][a-z0-9+.\-]*://)[^\s:/@]+:[^\s@/]{3,}@
        """,
        RegexOptions.IgnorePatternWhitespace | RegexOptions.CultureInvariant,
        matchTimeoutMilliseconds: 250)]
    private static partial Regex SecretPattern();

    public static bool ContainsSecret(string? text)
    {
        if (string.IsNullOrEmpty(text))
            return false;
        try
        {
            return SecretPattern().IsMatch(text);
        }
        catch (RegexMatchTimeoutException)
        {
            // Unscannable input is treated as sensitive.
            return true;
        }
    }

    /// <summary>Returns <paramref name="text"/> with every match replaced, or <c>null</c> when it cannot be scanned.</summary>
    public static string? Redact(string? text)
    {
        if (string.IsNullOrEmpty(text))
            return text;
        try
        {
            return SecretPattern().Replace(text, Mask);
        }
        catch (RegexMatchTimeoutException)
        {
            return null;
        }
    }
}
