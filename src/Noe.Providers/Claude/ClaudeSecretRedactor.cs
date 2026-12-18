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
    /// <c>Bearer &lt;token&gt;</c>, <c>Authorization:</c>, <c>Cookie:</c>/<c>Set-Cookie:</c> and <c>x-api-key:</c> headers,
    /// <c>--api-key &lt;value&gt;</c>, URL user-info (<c>scheme://user:pass@</c>, including an empty user or passwords
    /// containing <c>@</c> or <c>/</c>), and key/value or JSON pairs whose key names a credential
    /// (<c>api_key</c>, <c>token</c>, <c>bearerToken</c>, <c>password</c>, <c>client_secret</c>, <c>private_key</c>, …).
    /// Key names are kept and usage fields such as <c>*_tokens</c> are left unredacted.
    /// </summary>
    public static string Scrub(string? text, int maxChars = 512)
    {
        if (string.IsNullOrEmpty(text))
            return string.Empty;
        ArgumentOutOfRangeException.ThrowIfNegative(maxChars);
        // Redact before truncating, so a credential cut at the boundary cannot leave a readable prefix. The pre-bound
        // keeps work proportional to the output while leaving any cut far outside the returned window.
        int window = (int)Math.Min(text.Length, (long)maxChars * 2 + 1024);
        var slice = window == text.Length ? text : text[..window];
        var urlScrubbed = ScrubUrlUserInfo(slice);
        var scrubbed = CredentialPattern().Replace(urlScrubbed, static match =>
            match.Groups["keep"].Success ? match.Groups["keep"].Value + Redacted : Redacted);
        return scrubbed.Length > maxChars ? scrubbed[..maxChars] + "…" : scrubbed;
    }

    // Linear O(N) URL user-info redactor supporting passwords containing '@' or '/' without swallowing scoped paths
    // (e.g. https://user:pw@host/@scope/pkg) or query strings (e.g. https://user:pw@host/x?email=a@b.com).
    private static string ScrubUrlUserInfo(string text)
    {
        int index = text.IndexOf("://", StringComparison.Ordinal);
        if (index < 0)
            return text;

        System.Text.StringBuilder? sb = null;
        int copied = 0;
        int pos = 0;
        while ((index = text.IndexOf("://", pos, StringComparison.Ordinal)) >= 0)
        {
            int authorityStart = index + 3;
            if (!HasValidSchemeBefore(text, index))
            {
                pos = authorityStart;
                continue;
            }

            // Scan the authority token until whitespace, quote, or delimiter that ends the URL token.
            int tokenEnd = authorityStart;
            while (tokenEnd < text.Length && !IsUrlTokenTerminator(text[tokenEnd]))
                tokenEnd++;

            // Find the user-info separator ':' (must precede the '@', with no '/' or '@' before ':').
            int colon = -1;
            for (int i = authorityStart; i < tokenEnd; i++)
            {
                char c = text[i];
                if (c == ':')
                {
                    colon = i;
                    break;
                }
                if (c is '/' or '@' or '?' or '#')
                    break;
            }

            int lastAuthorityAt = -1;
            if (colon >= 0)
            {
                // Candidate '@' positions are followed by a valid host segment (no '@' or '/') ending at '/', '?', '#', or token end.
                // Once a valid authority '@' is found, stop at the start of the path/query/fragment so later '@' characters
                // (e.g. /@scope/pkg or ?email=a@b.com) are preserved.
                for (int i = colon + 1; i < tokenEnd; i++)
                {
                    if (lastAuthorityAt >= 0 && text[i] is '/' or '?' or '#')
                        break;
                    if (text[i] != '@')
                        continue;
                    int hostEnd = i + 1;
                    while (hostEnd < tokenEnd && text[hostEnd] is not ('/' or '?' or '#' or '@'))
                        hostEnd++;
                    if (hostEnd == tokenEnd || text[hostEnd] is '/' or '?' or '#')
                        lastAuthorityAt = i;
                }
            }

            if (lastAuthorityAt >= 0)
            {
                sb ??= new System.Text.StringBuilder(text.Length);
                sb.Append(text, copied, authorityStart - copied);
                sb.Append(Redacted);
                copied = lastAuthorityAt; // keep the '@'
                pos = lastAuthorityAt + 1;
            }
            else
            {
                pos = authorityStart;
            }
        }

        if (sb is null)
            return text;
        sb.Append(text, copied, text.Length - copied);
        return sb.ToString();
    }

    private static bool HasValidSchemeBefore(string text, int schemeEnd)
    {
        if (schemeEnd <= 0)
            return false;
        int i = schemeEnd - 1;
        while (i >= 0 && IsSchemeChar(text[i]))
            i--;
        int schemeStart = i + 1;
        if (schemeStart >= schemeEnd || !char.IsAsciiLetter(text[schemeStart]))
            return false;
        return schemeStart == 0 || !char.IsAsciiLetterOrDigit(text[schemeStart - 1]);
    }

    private static bool IsSchemeChar(char c) => char.IsAsciiLetterOrDigit(c) || c is '+' or '.' or '-';

    private static bool IsUrlTokenTerminator(char c) => char.IsWhiteSpace(c) || c is '"' or '\'' or ',' or ';';

    // Non-backtracking single-pass regex (guaranteed O(N) on adversarial input such as repeated "a-a-a-...").
    // Alternatives, in order: Authorization / Proxy-Authorization headers; Cookie / Set-Cookie headers; --api-key <value>;
    // key/value or JSON pairs whose key names a credential (the key is kept); known token shapes; any bearer token.
    // "token" only matches as a whole word, so usage fields such as "input_tokens" or "max_tokens" are left alone.
    [GeneratedRegex(
        @"(?<keep>(?i:\bproxy-authorization|\bauthorization)[""']?\s*[:=]\s*[""']?)(?:[A-Za-z][A-Za-z0-9\-]*\s+)?[^\s""',;]+"
        + @"|(?<keep>(?i:\bset-cookie|\bcookie)[""']?\s*[:=]\s*)(?:""(?:[^""\\]|\\.)*""|'[^']*'|[^\r\n""']+)"
        + @"|(?<keep>(?i:--api-key)\s+)(?:""(?:[^""\\]|\\.)*""|'[^']*'|[^\s""',;&}\]]+)"
        + @"|(?<keep>\b(?:[A-Za-z0-9]+[_\-])*(?i:x-api-key|api[_\-]?key|apikey|access[_\-]?key|account[_\-]?key|private[_\-]?key|secret[_\-]?key|client[_\-]?secret|secret|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|auth[_\-]?token|bearer[_\-]?token|session[_\-]?token|token|password|passwd|pwd|credentials?)\b[""']?\s*[:=]\s*)"
        + @"(?:""(?:[^""\\]|\\.)*""|'[^']*'|[^\s""',;&}\]]+)"
        + @"|sk-ant-[A-Za-z0-9_\-]{8,}|sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}"
        + @"|xox[abposr]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"
        + @"|(?i:\bbearer)\s+[^\s""'\\,;]+",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)]
    private static partial Regex CredentialPattern();
}
