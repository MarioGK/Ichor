using System.Net;
using System.Text.RegularExpressions;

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

/// <summary>
/// Secret-safe validator enforcing vault secret references (<c>${secret:...}</c>), RFC 7230 HTTP header names,
/// CRLF/control-character rejection, loopback/HTTPS transport URL checks, and command-line hygiene.
/// </summary>
public static partial class McpSecretValidator
{
    public const string SecretRefPrefix = "${secret:";

    private static readonly char[] ShellMetaCharacters = [';', '|', '&', '`', '>', '<', '\r', '\n', '\0'];

    private static readonly string[] CredentialPrefixes =
    [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "sk-",
        "sk_live_",
        "sk_test_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "AKIA",
        "ASIA",
        "AIza",
        "glpat-",
        "npm_",
        "hf_",
        "pk_live_",
        "rk_live_",
        "whsec_"
    ];

    [GeneratedRegex(@"\A\$\{secret:([A-Za-z0-9._:/-]+)\}\z", RegexOptions.CultureInvariant)]
    private static partial Regex ExactSecretRefRegex();

    [GeneratedRegex(@"\$\{secret:([^}]*)\}", RegexOptions.CultureInvariant)]
    private static partial Regex AnySecretRefRegex();

    [GeneratedRegex(@"\A(?:Bearer|Basic)[ \t]+(\S.*)\z", RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.CultureInvariant)]
    private static partial Regex AuthSchemeValueRegex();

    [GeneratedRegex(@"\A[!#$%&'*+\-.^_`|~0-9A-Za-z]+\z", RegexOptions.CultureInvariant)]
    private static partial Regex Rfc7230HeaderNameRegex();

    [GeneratedRegex(@"\A[A-Za-z_][A-Za-z0-9_]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex EnvVarNameRegex();

    /// <summary>
    /// Validates whether <paramref name="value"/> is an exact, safe vault reference (<c>${secret:mcp/github-token}</c>).
    /// </summary>
    public static bool IsExactSecretReference(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var match = ExactSecretRefRegex().Match(value);
        if (!match.Success)
        {
            return false;
        }

        var key = match.Groups[1].Value;
        return !key.Contains("..", StringComparison.Ordinal) &&
               !key.StartsWith('/') &&
               !key.EndsWith('/') &&
               !key.Contains("//", StringComparison.Ordinal);
    }

    /// <summary>
    /// Returns <see langword="true"/> if <paramref name="value"/> contains any <c>${secret:...}</c> template token.
    /// </summary>
    public static bool ContainsSecretTemplate(string? value)
        => !string.IsNullOrEmpty(value) && AnySecretRefRegex().IsMatch(value);

    /// <summary>
    /// Validates that every <c>${secret:...}</c> token embedded in <paramref name="value"/> is syntactically well-formed.
    /// </summary>
    public static bool AreAllSecretTemplatesValid(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return true;
        }

        foreach (Match match in AnySecretRefRegex().Matches(value))
        {
            if (!IsExactSecretReference(match.Value))
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>
    /// Extracts the secret reference key(s) from a string containing <c>${secret:...}</c> tokens.
    /// </summary>
    public static IReadOnlyList<string> ExtractSecretReferences(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return [];
        }

        var matches = AnySecretRefRegex().Matches(value);
        if (matches.Count == 0)
        {
            return [];
        }

        var refs = new List<string>(matches.Count);
        foreach (Match match in matches)
        {
            refs.Add(match.Groups[1].Value);
        }

        return refs;
    }

    /// <summary>
    /// Detects common raw plaintext credential prefixes, Bearer literals, or JWT-shaped values.
    /// Returns <see langword="false"/> for vault references (<c>${secret:...}</c>).
    /// </summary>
    public static bool LooksLikeRawCredential(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var trimmed = value.Trim();

        // Strip safe exact secret reference before scanning.
        if (IsExactSecretReference(trimmed))
        {
            return false;
        }

        // Handle "Bearer <token>" / "Basic <token>" (any whitespace including tabs) where <token> must be an exact vault ref.
        var authMatch = AuthSchemeValueRegex().Match(trimmed);
        if (authMatch.Success)
        {
            var tokenPart = authMatch.Groups[1].Value;
            if (IsExactSecretReference(tokenPart))
            {
                return false;
            }

            if (tokenPart.Length > 0)
            {
                return true;
            }
        }

        // Check anywhere in value after removing valid ${secret:...} placeholders.
        var scrubbed = AnySecretRefRegex().Replace(trimmed, string.Empty);
        foreach (var prefix in CredentialPrefixes)
        {
            if (scrubbed.Contains(prefix, StringComparison.Ordinal))
            {
                return true;
            }
        }

        // JWT-shaped literal (eyJ... . ... . ...).
        if (scrubbed.Contains("eyJ", StringComparison.Ordinal))
        {
            var parts = scrubbed.Split('.');
            if (parts.Length >= 3 && parts[0].Length >= 10 && parts[1].Length >= 10)
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// Validates an RFC 7230 HTTP header token name (disallows empty, whitespace, CRLF, colon, separators).
    /// </summary>
    public static bool IsValidHttpHeaderName(string? headerName)
        => !string.IsNullOrEmpty(headerName) && Rfc7230HeaderNameRegex().IsMatch(headerName);

    /// <summary>
    /// Validates that a string contains no disallowed C0 or DEL control characters.
    /// HTAB (<c>\t</c>) is permitted only when <paramref name="allowTab"/> is <see langword="true"/>.
    /// </summary>
    public static bool ContainsControlOrCrlf(string? value, bool allowTab = false)
    {
        if (string.IsNullOrEmpty(value))
        {
            return false;
        }

        foreach (char ch in value)
        {
            if (ch == '\t' && allowTab)
            {
                continue;
            }

            if (ch < 0x20 || ch == 0x7F)
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// Validates an MCP server registration request and returns all secret-safe diagnostics found.
    /// </summary>
    public static IReadOnlyList<McpDiagnostic> Validate(McpServerRegistrationRequest request, IMcpUpstreamAdapter? adapter = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var diagnostics = new List<McpDiagnostic>();
        var headerValidator = adapter is not null
            ? (Func<string, bool>)adapter.IsValidHttpHeaderName
            : IsValidHttpHeaderName;

        if (string.IsNullOrWhiteSpace(request.Name) || ContainsControlOrCrlf(request.Name))
        {
            diagnostics.Add(new McpDiagnostic("invalid_name", "MCP server name must be non-empty and free of control characters.", request.Name, "name"));
        }

        if (request.Scope == McpScope.Global && request.ScopeId is not null)
        {
            diagnostics.Add(new McpDiagnostic("invalid_scope", "Global MCP servers cannot specify a scopeId.", request.Name, "scopeId"));
        }
        else if (request.Scope == McpScope.Project && string.IsNullOrWhiteSpace(request.ScopeId))
        {
            diagnostics.Add(new McpDiagnostic("invalid_scope", "Project-scoped MCP servers require a non-empty scopeId.", request.Name, "scopeId"));
        }

        if (request.Transport == McpTransportKind.Stdio)
        {
            ValidateStdio(request, diagnostics);
        }
        else
        {
            ValidateRemote(request, diagnostics);
        }

        // Validate args hygiene for all transports if provided.
        bool prevWasSecretFlag = false;
        bool prevWasHeaderFlag = false;
        for (int i = 0; i < request.Args.Count; i++)
        {
            var arg = request.Args[i];
            bool isValueForSecretFlag = prevWasSecretFlag;
            bool isValueForHeaderFlag = prevWasHeaderFlag;
            prevWasSecretFlag = false;
            prevWasHeaderFlag = false;

            if (ContainsControlOrCrlf(arg))
            {
                diagnostics.Add(new McpDiagnostic("invalid_arg", "Command argument contains disallowed control characters.", request.Name, $"args[{i}]"));
            }
            else if (isValueForHeaderFlag)
            {
                if (!string.IsNullOrEmpty(arg))
                {
                    ValidateCliHeaderArg(arg, request.Name, $"args[{i}]", diagnostics);
                }
            }
            else if (TryExtractHeaderFlagValue(arg, out var inlineHeaderVal))
            {
                if (!string.IsNullOrEmpty(inlineHeaderVal))
                {
                    ValidateCliHeaderArg(inlineHeaderVal, request.Name, $"args[{i}]", diagnostics);
                }
            }
            else if (ContainsSecretTemplate(arg))
            {
                diagnostics.Add(new McpDiagnostic(
                    "vault_secret_in_arguments",
                    "CLI arguments must not reference '${secret:...}' because process arguments leak via ps and /proc/pid/cmdline. Pass secrets via 'env' or 'headers' instead.",
                    request.Name,
                    $"args[{i}]"));
            }
            else if (isValueForSecretFlag && !string.IsNullOrEmpty(arg))
            {
                var code = LooksLikeRawCredential(arg) ? "plaintext_credential_detected" : "secret_reference_required";
                diagnostics.Add(new McpDiagnostic(
                    code,
                    "CLI secret flag must not pass a literal secret value. Pass secrets via 'env' or 'headers' using '${secret:...}' instead.",
                    request.Name,
                    $"args[{i}]"));
            }
            else if (LooksLikeRawCredential(arg))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    "CLI argument appears to contain a raw plaintext credential. Use a vault reference in 'env' or 'headers' instead.",
                    request.Name,
                    $"args[{i}]"));
            }
            else if (McpRedactionHelper.IsHeaderFlag(arg))
            {
                prevWasHeaderFlag = true;
            }
            else if (McpRedactionHelper.TryGetAttachedShortSecretFlag(arg, out var shortFlag, out var shortVal))
            {
                var code = LooksLikeRawCredential(shortVal) ? "plaintext_credential_detected" : "secret_reference_required";
                diagnostics.Add(new McpDiagnostic(
                    code,
                    $"CLI flag '{shortFlag}' must not pass a literal secret value. Pass secrets via 'env' or 'headers' using '${{secret:...}}' instead.",
                    request.Name,
                    $"args[{i}]"));
            }
            else
            {
                int eq = arg.IndexOf('=');
                if (eq > 0 && arg.StartsWith('-'))
                {
                    var flag = arg[..eq];
                    var val = arg[(eq + 1)..];
                    if (McpRedactionHelper.IsSecretFlag(flag) && !string.IsNullOrEmpty(val))
                    {
                        var code = LooksLikeRawCredential(val) ? "plaintext_credential_detected" : "secret_reference_required";
                        diagnostics.Add(new McpDiagnostic(
                            code,
                            $"CLI flag '{flag}' must not pass a literal secret value. Pass secrets via 'env' or 'headers' using '${{secret:...}}' instead.",
                            request.Name,
                            $"args[{i}]"));
                    }
                }
                else if (McpRedactionHelper.IsSecretFlag(arg))
                {
                    prevWasSecretFlag = true;
                }
            }
        }

        // Validate environment variables.
        foreach (var (key, value) in request.Env)
        {
            if (!EnvVarNameRegex().IsMatch(key))
            {
                diagnostics.Add(new McpDiagnostic("invalid_env_name", $"Environment variable name '{key}' is invalid.", request.Name, $"env.{key}"));
                continue;
            }

            if (ContainsControlOrCrlf(value))
            {
                diagnostics.Add(new McpDiagnostic("invalid_env_value", $"Environment variable '{key}' contains disallowed control characters.", request.Name, $"env.{key}"));
                continue;
            }

            if (!AreAllSecretTemplatesValid(value))
            {
                diagnostics.Add(new McpDiagnostic("invalid_secret_ref", $"Environment variable '{key}' contains a malformed vault secret reference.", request.Name, $"env.{key}"));
                continue;
            }

            if (LooksLikeRawCredential(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    $"Environment variable '{key}' appears to contain a raw plaintext credential. Store it as '${{secret:...}}' instead.",
                    request.Name,
                    $"env.{key}"));
            }
            else if (McpRedactionHelper.IsSensitiveKey(key) && !IsAllowedSensitiveValue(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "secret_reference_required",
                    $"Sensitive environment variable '{key}' must reference a vault secret ('${{secret:...}}').",
                    request.Name,
                    $"env.{key}"));
            }
        }

        // Validate HTTP headers (RFC 7230 name, CRLF-free, secret-safe values).
        foreach (var (key, value) in request.Headers)
        {
            if (ContainsControlOrCrlf(key) || !headerValidator(key))
            {
                diagnostics.Add(new McpDiagnostic("invalid_header_name", "HTTP header name must be a valid RFC 7230 token without CR/LF characters.", request.Name, "headers"));
                continue;
            }

            if (ContainsControlOrCrlf(value, allowTab: true))
            {
                diagnostics.Add(new McpDiagnostic("invalid_header_value", $"HTTP header '{key}' contains disallowed control characters.", request.Name, $"headers.{key}"));
                continue;
            }

            if (!AreAllSecretTemplatesValid(value))
            {
                diagnostics.Add(new McpDiagnostic("invalid_secret_ref", $"HTTP header '{key}' contains a malformed vault secret reference.", request.Name, $"headers.{key}"));
                continue;
            }

            if (LooksLikeRawCredential(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    $"HTTP header '{key}' appears to contain a raw plaintext credential. Store it as '${{secret:...}}' instead.",
                    request.Name,
                    $"headers.{key}"));
            }
            else if (McpRedactionHelper.IsSensitiveKey(key) && !IsAllowedSensitiveValue(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "secret_reference_required",
                    $"Sensitive HTTP header '{key}' must reference a vault secret ('${{secret:...}}').",
                    request.Name,
                    $"headers.{key}"));
            }
        }

        // Validate OAuth config.
        if (request.OAuth is { } oauth)
        {
            if (!string.IsNullOrEmpty(oauth.ClientSecretRef))
            {
                if (ContainsControlOrCrlf(oauth.ClientSecretRef))
                {
                    diagnostics.Add(new McpDiagnostic(
                        "invalid_secret_ref",
                        "OAuth client secret reference contains disallowed control characters.",
                        request.Name,
                        "oauth.clientSecretRef"));
                }
                else if (LooksLikeRawCredential(oauth.ClientSecretRef) || !IsExactSecretReference(oauth.ClientSecretRef))
                {
                    diagnostics.Add(new McpDiagnostic(
                        "plaintext_credential_detected",
                        "OAuth client secret must be stored strictly as a vault reference ('${secret:...}').",
                        request.Name,
                        "oauth.clientSecretRef"));
                }
            }

            if (!string.IsNullOrEmpty(oauth.RedirectUri) && !IsValidEndpointUrl(oauth.RedirectUri))
            {
                diagnostics.Add(new McpDiagnostic(
                    "invalid_oauth_redirect_uri",
                    "OAuth redirect URI must use https:// or loopback http://.",
                    request.Name,
                    "oauth.redirectUri"));
            }
        }

        return diagnostics;
    }

    public static bool IsValidEndpointUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url) || ContainsControlOrCrlf(url))
        {
            return false;
        }

        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            return false;
        }

        if (uri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return !string.IsNullOrEmpty(uri.Host);
        }

        if (uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase))
        {
            return IsLoopbackHost(uri.Host);
        }

        return false;
    }

    private static bool IsLoopbackHost(string host)
    {
        if (string.IsNullOrEmpty(host))
        {
            return false;
        }

        var normalized = host.Trim('[', ']');
        if (normalized.Equals("localhost", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return IPAddress.TryParse(normalized, out var ip) && IPAddress.IsLoopback(ip);
    }

    private static void ValidateStdio(McpServerRegistrationRequest request, List<McpDiagnostic> diagnostics)
    {
        if (string.IsNullOrWhiteSpace(request.Command))
        {
            diagnostics.Add(new McpDiagnostic("missing_command", "Stdio MCP servers require a non-empty command.", request.Name, "command"));
            return;
        }

        if (ContainsSecretTemplate(request.Command))
        {
            diagnostics.Add(new McpDiagnostic(
                "vault_secret_in_arguments",
                "Command executable must not reference '${secret:...}'.",
                request.Name,
                "command"));
        }
        else if (request.Command.IndexOfAny(ShellMetaCharacters) >= 0 ||
                 request.Command.Contains("$(", StringComparison.Ordinal) ||
                 ContainsControlOrCrlf(request.Command))
        {
            diagnostics.Add(new McpDiagnostic(
                "invalid_command",
                "Command contains disallowed shell metacharacters or control characters.",
                request.Name,
                "command"));
        }

        if (!string.IsNullOrEmpty(request.Cwd) && ContainsControlOrCrlf(request.Cwd))
        {
            diagnostics.Add(new McpDiagnostic("invalid_cwd", "Working directory contains control characters.", request.Name, "cwd"));
        }
    }

    private static void ValidateRemote(McpServerRegistrationRequest request, List<McpDiagnostic> diagnostics)
    {
        if (string.IsNullOrWhiteSpace(request.Url))
        {
            diagnostics.Add(new McpDiagnostic("missing_url", "HTTP/SSE MCP servers require a non-empty URL.", request.Name, "url"));
            return;
        }

        if (!IsValidEndpointUrl(request.Url))
        {
            diagnostics.Add(new McpDiagnostic(
                "invalid_url",
                "MCP transport URL must use https:// or loopback http:// (localhost, 127.0.0.1, ::1).",
                request.Name,
                "url"));
            return;
        }

        if (Uri.TryCreate(request.Url, UriKind.Absolute, out var uri))
        {
            if (!string.IsNullOrEmpty(uri.UserInfo))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    "MCP transport URL must not contain embedded userinfo credentials.",
                    request.Name,
                    "url"));
            }

            if (!string.IsNullOrEmpty(uri.Query) && (LooksLikeRawCredential(uri.Query) || HasSensitiveQueryParameter(uri.Query)))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    "MCP transport URL query string appears to contain a raw credential. Use headers with '${secret:...}' instead.",
                    request.Name,
                    "url"));
            }

            if (!string.IsNullOrEmpty(uri.Fragment))
            {
                var fragment = uri.Fragment.TrimStart('#');
                if (!string.IsNullOrEmpty(fragment) &&
                    (LooksLikeRawCredential(fragment) ||
                     LooksLikeRawCredential(SafeUnescape(fragment)) ||
                     HasSensitiveQueryParameter(fragment)))
                {
                    diagnostics.Add(new McpDiagnostic(
                        "plaintext_credential_detected",
                        "MCP transport URL fragment appears to contain a raw credential. Use headers with '${secret:...}' instead.",
                        request.Name,
                        "url"));
                }
            }
        }
    }

    private static bool TryExtractHeaderFlagValue(string arg, out string value)
    {
        if (arg.StartsWith("--header=", StringComparison.OrdinalIgnoreCase) ||
            arg.StartsWith("--header:", StringComparison.OrdinalIgnoreCase))
        {
            value = arg["--header=".Length..];
            return true;
        }

        if (arg.StartsWith("-H=", StringComparison.Ordinal) ||
            arg.StartsWith("-H:", StringComparison.Ordinal))
        {
            value = arg[3..];
            return true;
        }

        if (arg.Length > 2 && arg.StartsWith("-H", StringComparison.Ordinal))
        {
            value = arg[2..];
            return true;
        }

        value = string.Empty;
        return false;
    }

    private static void ValidateCliHeaderArg(string headerSpec, string serverName, string field, List<McpDiagnostic> diagnostics)
    {
        int colon = headerSpec.IndexOf(':');
        if (colon > 0)
        {
            var name = headerSpec[..colon].Trim();
            var value = headerSpec[(colon + 1)..].Trim();

            if (!AreAllSecretTemplatesValid(value))
            {
                diagnostics.Add(new McpDiagnostic("invalid_secret_ref", $"CLI header '{name}' contains a malformed vault secret reference.", serverName, field));
            }
            else if (LooksLikeRawCredential(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "plaintext_credential_detected",
                    $"CLI header '{name}' appears to contain a raw plaintext credential. Store it as '${{secret:...}}' instead.",
                    serverName,
                    field));
            }
            else if (McpRedactionHelper.IsSensitiveKey(name) && !IsAllowedSensitiveValue(value))
            {
                diagnostics.Add(new McpDiagnostic(
                    "secret_reference_required",
                    $"Sensitive CLI header '{name}' must reference a vault secret ('${{secret:...}}').",
                    serverName,
                    field));
            }

            return;
        }

        if (ContainsSecretTemplate(headerSpec))
        {
            diagnostics.Add(new McpDiagnostic(
                "vault_secret_in_arguments",
                "CLI arguments must not reference '${secret:...}' because process arguments leak via ps and /proc/pid/cmdline. Pass secrets via 'env' or 'headers' instead.",
                serverName,
                field));
        }
        else if (LooksLikeRawCredential(headerSpec))
        {
            diagnostics.Add(new McpDiagnostic(
                "plaintext_credential_detected",
                "CLI argument appears to contain a raw plaintext credential. Use a vault reference in 'env' or 'headers' instead.",
                serverName,
                field));
        }
    }

    private static bool IsAllowedSensitiveValue(string value)
    {
        if (string.IsNullOrEmpty(value) || IsExactSecretReference(value))
        {
            return true;
        }

        var authMatch = AuthSchemeValueRegex().Match(value);
        return authMatch.Success && IsExactSecretReference(authMatch.Groups[1].Value);
    }

    private static bool HasSensitiveQueryParameter(string query)
    {
        var trimmed = query.TrimStart('?');
        foreach (var pair in trimmed.Split(['&', ';'], StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = pair.IndexOf('=');
            if (eq <= 0)
            {
                var rawSolo = (eq == 0 ? pair[1..] : pair).Replace('+', ' ');
                if (LooksLikeRawCredential(SafeUnescape(rawSolo)))
                {
                    return true;
                }

                continue;
            }

            var rawKey = pair[..eq].Replace('+', ' ');
            var rawVal = pair[(eq + 1)..].Replace('+', ' ');
            var key = SafeUnescape(rawKey);
            var val = SafeUnescape(rawVal);
            if ((McpRedactionHelper.IsSensitiveKey(key) && !string.IsNullOrEmpty(val)) ||
                LooksLikeRawCredential(val))
            {
                return true;
            }
        }

        return false;
    }

    private static string SafeUnescape(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return value;
        }

        try
        {
            return Uri.UnescapeDataString(value);
        }
        catch (UriFormatException)
        {
            return value;
        }
    }
}
