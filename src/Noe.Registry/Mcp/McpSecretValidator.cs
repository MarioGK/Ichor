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

    private static readonly string[] SecretFlagNames =
    [
        "--token", "--api-key", "--apikey", "--secret", "--password", "--pass",
        "--auth", "--authorization", "--access-token", "--bearer", "--key",
        "-p"
    ];

    public static bool IsSecretFlag(string arg)
    {
        foreach (var flag in SecretFlagNames)
        {
            if (arg.Equals(flag, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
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
            return qIndex >= 0 ? url[..qIndex] : url;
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

    [GeneratedRegex(@"^\$\{secret:([A-Za-z0-9._:/-]+)\}$", RegexOptions.CultureInvariant)]
    private static partial Regex ExactSecretRefRegex();

    [GeneratedRegex(@"\$\{secret:([^}]*)\}", RegexOptions.CultureInvariant)]
    private static partial Regex AnySecretRefRegex();

    [GeneratedRegex(@"^(?:Bearer|Basic)\s+(\S.*)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AuthSchemeValueRegex();

    [GeneratedRegex(@"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$", RegexOptions.CultureInvariant)]
    private static partial Regex Rfc7230HeaderNameRegex();

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_]*$", RegexOptions.CultureInvariant)]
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
    /// Validates that a string contains no CR, LF, or NUL control characters.
    /// </summary>
    public static bool ContainsControlOrCrlf(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return false;
        }

        foreach (char ch in value)
        {
            if (ch is '\r' or '\n' or '\0')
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
        for (int i = 0; i < request.Args.Count; i++)
        {
            var arg = request.Args[i];
            bool isValueForSecretFlag = prevWasSecretFlag;
            prevWasSecretFlag = false;

            if (ContainsControlOrCrlf(arg))
            {
                diagnostics.Add(new McpDiagnostic("invalid_arg", "Command argument contains CR, LF, or NUL control characters.", request.Name, $"args[{i}]"));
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
                diagnostics.Add(new McpDiagnostic("invalid_env_value", $"Environment variable '{key}' contains CR, LF, or NUL control characters.", request.Name, $"env.{key}"));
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

            if (ContainsControlOrCrlf(value))
            {
                diagnostics.Add(new McpDiagnostic("invalid_header_value", $"HTTP header '{key}' contains CR, LF, or NUL control characters.", request.Name, $"headers.{key}"));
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
                if (LooksLikeRawCredential(oauth.ClientSecretRef) || !IsExactSecretReference(oauth.ClientSecretRef))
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
        else if (request.Command.IndexOfAny(ShellMetaCharacters) >= 0 || request.Command.Contains("$(", StringComparison.Ordinal))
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
        foreach (var pair in trimmed.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = pair.IndexOf('=');
            if (eq <= 0)
            {
                continue;
            }

            var rawKey = pair[..eq].Replace('+', ' ');
            var rawVal = pair[(eq + 1)..].Replace('+', ' ');
            var key = Uri.UnescapeDataString(rawKey);
            var val = Uri.UnescapeDataString(rawVal);
            if (McpRedactionHelper.IsSensitiveKey(key) && !string.IsNullOrEmpty(val))
            {
                return true;
            }
        }

        return false;
    }
}
