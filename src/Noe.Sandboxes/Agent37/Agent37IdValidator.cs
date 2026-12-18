using System.Globalization;
using System.Text.RegularExpressions;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Strict identifier, header, path, and URL validation for Agent 37 management and guest planes (§10.1, F03 §4.1).
/// Prevents SSRF, path traversal, and subdomain injection into <c>https://{id}-{port}.agent37.app</c>.
/// </summary>
public static partial class Agent37IdValidator
{
    public const int MaxInstanceIdLength = 63;
    public const int MaxIdempotencyKeyLength = 255;
    public const int MaxExecNameLength = 128;

    private static readonly HashSet<string> ReservedEnvNames = new(StringComparer.Ordinal)
    {
        "AGENT37_INSTANCE_ID",
        "AGENT37_RUNTIME_IMAGE_REF",
        "AGENT37_AGENT_TYPE",
        "AGENT37_GATEWAY_PORT",
        "OPENCLAW_GATEWAY_PORT",
        "OPENCLAW_CONTROL_UI_INSTANCE_ORIGIN"
    };

    [GeneratedRegex("^[a-z0-9]{1,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex InstanceIdRegex();

    [GeneratedRegex("^[A-Za-z0-9_-]{1,255}$", RegexOptions.CultureInvariant)]
    private static partial Regex IdempotencyKeyRegex();

    [GeneratedRegex("^[A-Za-z0-9_.-]{1,128}$", RegexOptions.CultureInvariant)]
    private static partial Regex ResourceIdRegex();

    [GeneratedRegex("^[A-Z][A-Z0-9_]*$", RegexOptions.CultureInvariant)]
    private static partial Regex EnvVarNameRegex();

    [GeneratedRegex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$", RegexOptions.CultureInvariant)]
    private static partial Regex HostSuffixRegex();

    [GeneratedRegex("^\\d{4}-\\d{2}-\\d{2}$", RegexOptions.CultureInvariant)]
    private static partial Regex IsoDateRegex();

    [GeneratedRegex("^\\d{4}-\\d{2}$", RegexOptions.CultureInvariant)]
    private static partial Regex IsoMonthRegex();

    /// <summary>
    /// Returns true if <paramref name="instanceId"/> matches Agent 37's strict allowlist <c>^[a-z0-9]{1,63}$</c>.
    /// </summary>
    public static bool IsValidInstanceId(string? instanceId) =>
        !string.IsNullOrEmpty(instanceId) && InstanceIdRegex().IsMatch(instanceId);

    /// <summary>
    /// Validates an Agent 37 instance ID against <c>^[a-z0-9]{1,63}$</c> or throws <see cref="ArgumentException"/>.
    /// </summary>
    public static string ValidateInstanceId(string? instanceId, string? paramName = null)
    {
        if (!IsValidInstanceId(instanceId))
        {
            throw new ArgumentException(
                "Invalid Agent 37 instance ID. Expected 1-63 lowercase ASCII alphanumeric characters (^[a-z0-9]{1,63}$).",
                paramName ?? nameof(instanceId));
        }

        return instanceId!;
    }

    /// <summary>
    /// Validates a <see cref="SandboxExternalId"/> for use in Agent 37 URLs or throws <see cref="ArgumentException"/>.
    /// </summary>
    public static string ValidateInstanceId(SandboxExternalId id, string? paramName = null) =>
        ValidateInstanceId(id.Value, paramName ?? nameof(id));

    /// <summary>
    /// Returns true if <paramref name="idempotencyKey"/> matches <c>^[A-Za-z0-9_-]{1,255}$</c> (no colons).
    /// </summary>
    public static bool IsValidIdempotencyKey(string? idempotencyKey) =>
        !string.IsNullOrEmpty(idempotencyKey) && IdempotencyKeyRegex().IsMatch(idempotencyKey);

    /// <summary>
    /// Validates an Agent 37 <c>Idempotency-Key</c> header value against <c>^[A-Za-z0-9_-]{1,255}$</c>.
    /// Rejects colons and any other disallowed characters.
    /// </summary>
    public static string ValidateIdempotencyKey(string? idempotencyKey, string? paramName = null)
    {
        if (!IsValidIdempotencyKey(idempotencyKey))
        {
            throw new ArgumentException(
                "Invalid Agent 37 Idempotency-Key. Expected 1-255 ASCII letters, digits, hyphens, or underscores (^[A-Za-z0-9_-]{1,255}$); colons are prohibited.",
                paramName ?? nameof(idempotencyKey));
        }

        return idempotencyKey!;
    }

    /// <summary>
    /// Formats a compliant Agent 37 create idempotency key as <c>sbx-create-{intentId}</c> (hyphens/underscores only, no colons).
    /// </summary>
    public static string FormatCreateIdempotencyKey(IntentKey intentKey) =>
        FormatCreateIdempotencyKey(intentKey.Value);

    /// <summary>
    /// Formats a compliant Agent 37 create idempotency key as <c>sbx-create-{intentId}</c> and validates the result.
    /// </summary>
    public static string FormatCreateIdempotencyKey(string intentId)
    {
        if (string.IsNullOrWhiteSpace(intentId))
            throw new ArgumentException("Intent ID is required to format an Agent 37 Idempotency-Key.", nameof(intentId));

        string formatted = $"sbx-create-{intentId}";
        return ValidateIdempotencyKey(formatted, nameof(intentId));
    }

    /// <summary>
    /// Validates a guest port (1..65535 and not one of Agent 37's reserved platform ports: 22022, 22023, 3737, 7681).
    /// </summary>
    public static int ValidateGuestPort(int port, string? paramName = null)
    {
        if (port is < 1 or > 65535 || SandboxDefaults.IsReservedGuestPort(port))
        {
            throw new ArgumentOutOfRangeException(
                paramName ?? nameof(port),
                port,
                $"Guest port {port} is invalid or reserved by Agent 37 (reserved: 22022, 22023, 3737, 7681).");
        }

        return port;
    }

    /// <summary>
    /// Validates a relative guest HTTP path. Rejects <c>/health</c> (edge-reserved, including with query,
    /// fragment, trailing/repeated slashes, or percent-encoding), traversal, schemes, and control characters (T19-L1).
    /// </summary>
    public static string ValidateGuestPath(string? path, string? paramName = null)
    {
        if (string.IsNullOrWhiteSpace(path) || !path.StartsWith('/'))
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest path. Path must start with '/' and must not target the edge-reserved '/health' route.",
                paramName ?? nameof(path));
        }

        string value = path;
        if (value.StartsWith("//", StringComparison.Ordinal) ||
            value.Contains('\\', StringComparison.Ordinal) ||
            value.Contains("..", StringComparison.Ordinal) ||
            value.Contains("://", StringComparison.Ordinal) ||
            value.Contains('@', StringComparison.Ordinal))
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest path. Traversal or authority characters are not allowed.",
                paramName ?? nameof(path));
        }

        foreach (char c in value)
        {
            if (char.IsControl(c) || char.IsWhiteSpace(c))
            {
                throw new ArgumentException(
                    "Invalid Agent 37 guest path. Control and whitespace characters are not allowed.",
                    paramName ?? nameof(path));
            }
        }

        int queryOrFragmentIndex = value.IndexOfAny(['?', '#']);
        string rawPathPart = queryOrFragmentIndex >= 0 ? value[..queryOrFragmentIndex] : value;

        string decodedPathPart;
        try
        {
            decodedPathPart = Uri.UnescapeDataString(rawPathPart);
        }
        catch (UriFormatException ex)
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest path. Malformed percent-encoding in URI path.",
                paramName ?? nameof(path),
                ex);
        }

        if (decodedPathPart.Contains('\\', StringComparison.Ordinal) ||
            decodedPathPart.Contains("..", StringComparison.Ordinal))
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest path. Traversal characters are not allowed.",
                paramName ?? nameof(path));
        }

        foreach (char c in decodedPathPart)
        {
            if (char.IsControl(c) || char.IsWhiteSpace(c))
            {
                throw new ArgumentException(
                    "Invalid Agent 37 guest path. Control and whitespace characters are not allowed.",
                    paramName ?? nameof(path));
            }
        }

        string normalizedRawPath = NormalizeGuestPathComponent(rawPathPart);
        string normalizedDecodedPath = NormalizeGuestPathComponent(decodedPathPart);

        if (IsReservedGuestPath(normalizedRawPath) ||
            IsReservedGuestPath(normalizedDecodedPath) ||
            !SandboxDefaults.IsValidGuestPath(normalizedRawPath) ||
            !SandboxDefaults.IsValidGuestPath(normalizedDecodedPath))
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest path. Path must start with '/' and must not target the edge-reserved '/health' route.",
                paramName ?? nameof(path));
        }

        return value;
    }

    private static string NormalizeGuestPathComponent(string pathPart)
    {
        if (string.IsNullOrEmpty(pathPart))
            return string.Empty;

        Span<char> buffer = pathPart.Length <= 256 ? stackalloc char[pathPart.Length] : new char[pathPart.Length];
        int length = 0;
        bool previousSlash = false;

        foreach (char c in pathPart)
        {
            if (c == '/')
            {
                if (previousSlash)
                    continue;
                previousSlash = true;
            }
            else
            {
                previousSlash = false;
            }

            buffer[length++] = c;
        }

        while (length > 1 && buffer[length - 1] == '/')
            length--;

        return new string(buffer[..length]);
    }

    private static bool IsReservedGuestPath(string normalizedPath) =>
        string.Equals(normalizedPath, "/health", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Validates an Agent 37 host suffix (e.g., <c>agent37.app</c>).
    /// </summary>
    public static string ValidateHostSuffix(string? hostSuffix, string? paramName = null)
    {
        if (string.IsNullOrWhiteSpace(hostSuffix) || !HostSuffixRegex().IsMatch(hostSuffix))
        {
            throw new ArgumentException(
                "Invalid Agent 37 guest host suffix. Expected a lowercase DNS suffix such as 'agent37.app'.",
                paramName ?? nameof(hostSuffix));
        }

        return hostSuffix;
    }

    /// <summary>
    /// Builds and verifies a guest URL <c>https://{id}-{port}.{guestHostSuffix}{relativePath}</c> with strict host pinning.
    /// </summary>
    public static Uri BuildGuestUri(
        SandboxExternalId id,
        int port,
        string relativePath,
        string guestHostSuffix = "agent37.app")
    {
        string validId = ValidateInstanceId(id, nameof(id));
        int validPort = ValidateGuestPort(port, nameof(port));
        string validPath = ValidateGuestPath(relativePath, nameof(relativePath));
        string validSuffix = ValidateHostSuffix(guestHostSuffix, nameof(guestHostSuffix));

        string expectedHost = string.Create(
            CultureInfo.InvariantCulture,
            $"{validId}-{validPort}.{validSuffix}");
        var uri = new Uri($"https://{expectedHost}{validPath}", UriKind.Absolute);

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.Ordinal) ||
            !string.Equals(uri.Host, expectedHost, StringComparison.Ordinal) ||
            !string.IsNullOrEmpty(uri.UserInfo) ||
            !uri.IsDefaultPort)
        {
            throw new ArgumentException("Constructed Agent 37 guest URI failed host-pinning verification.", nameof(relativePath));
        }

        return uri;
    }

    /// <summary>
    /// Validates an Agent 37 resource identifier (template name, template build ID, webhook ID) to prevent path traversal.
    /// </summary>
    public static string ValidateResourceId(string? resourceId, string? paramName = null)
    {
        if (string.IsNullOrEmpty(resourceId) ||
            !ResourceIdRegex().IsMatch(resourceId) ||
            resourceId.Contains("..", StringComparison.Ordinal))
        {
            throw new ArgumentException(
                "Invalid Agent 37 resource identifier. Expected 1-128 safe identifier characters without path traversal.",
                paramName ?? nameof(resourceId));
        }

        return resourceId;
    }

    /// <summary>
    /// Validates an optional <c>exec.name</c> idempotency token (1-128 chars, safe ASCII characters).
    /// </summary>
    public static string ValidateExecName(string? name, string? paramName = null)
    {
        if (string.IsNullOrEmpty(name) || name.Length > MaxExecNameLength || !IdempotencyKeyRegex().IsMatch(name))
        {
            throw new ArgumentException(
                "Invalid Agent 37 exec name. Expected 1-128 ASCII letters, digits, hyphens, or underscores.",
                paramName ?? nameof(name));
        }

        return name;
    }

    /// <summary>
    /// Validates an environment variable key against Agent 37 naming rules and reserved-name restrictions (F03 §4.3).
    /// </summary>
    public static string ValidateEnvVarName(string? name, string? paramName = null)
    {
        if (string.IsNullOrEmpty(name) || !EnvVarNameRegex().IsMatch(name))
        {
            throw new ArgumentException(
                "Invalid Agent 37 environment variable name. Expected ^[A-Z][A-Z0-9_]*$.",
                paramName ?? nameof(name));
        }

        if (ReservedEnvNames.Contains(name))
        {
            throw new ArgumentException(
                $"Environment variable '{name}' is reserved by Agent 37 and cannot be set.",
                paramName ?? nameof(name));
        }

        return name;
    }

    /// <summary>
    /// Validates a <c>YYYY-MM-DD</c> date string for usage queries.
    /// </summary>
    public static string ValidateIsoDate(string? date, string? paramName = null)
    {
        if (string.IsNullOrEmpty(date) ||
            !IsoDateRegex().IsMatch(date) ||
            !DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
        {
            throw new ArgumentException("Expected date in YYYY-MM-DD format.", paramName ?? nameof(date));
        }

        return date;
    }

    /// <summary>
    /// Validates a <c>YYYY-MM</c> month string for per-instance usage queries.
    /// </summary>
    public static string ValidateIsoMonth(string? month, string? paramName = null)
    {
        if (string.IsNullOrEmpty(month) ||
            !IsoMonthRegex().IsMatch(month) ||
            !DateOnly.TryParseExact(month + "-01", "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
        {
            throw new ArgumentException("Expected month in YYYY-MM format.", paramName ?? nameof(month));
        }

        return month;
    }
}
