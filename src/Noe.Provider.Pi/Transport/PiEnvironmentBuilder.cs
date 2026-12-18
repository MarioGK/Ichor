using System.Text;
using Noe.Primitives;

namespace Noe.Provider.Pi.Transport;

/// <summary>
/// Validates CLI arguments passed through <see cref="System.Diagnostics.ProcessStartInfo.ArgumentList"/>
/// to prevent option injection (leading-<c>-</c>) and control-character smuggling.
/// </summary>
public static class PiArgumentGuard
{
    /// <summary>
    /// Validates a non-flag positional or flag-value argument, rejecting NUL/newline characters and leading <c>-</c>.
    /// </summary>
    public static string RequireSafeValue(string value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);

        if (value.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new ArgumentException("Argument contains disallowed control characters.", paramName);
        }

        if (value.StartsWith('-'))
        {
            throw new ArgumentException(
                $"Argument value '{value}' must not start with '-' to prevent CLI option injection.",
                paramName);
        }

        return value;
    }

    /// <summary>
    /// Validates a path argument. Relative paths starting with <c>-</c> are rejected rather than passed as flags.
    /// </summary>
    public static string RequireSafePath(string path, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, paramName);

        if (path.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new ArgumentException("Path contains disallowed control characters.", paramName);
        }

        if (path.StartsWith('-'))
        {
            throw new ArgumentException(
                $"Path argument '{path}' must not start with '-' to prevent CLI option injection.",
                paramName);
        }

        return path;
    }

    /// <summary>
    /// Validates a binary executable path or command name.
    /// </summary>
    public static string RequireSafeBinary(string binaryPath, string paramName = "binaryPath")
    {
        return RequireSafePath(binaryPath, paramName);
    }

    /// <summary>
    /// Validates an extra argument token for control characters.
    /// </summary>
    public static string RequireSafeToken(string token, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(token, paramName);

        if (token.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new ArgumentException("Argument token contains disallowed control characters.", paramName);
        }

        return token;
    }
}

/// <summary>
/// Builds strictly isolated environment dictionaries for Pi child processes, stripping all ambient
/// host credentials (API keys, OAuth tokens, forge tokens) so provider instances never bleed secrets.
/// </summary>
public static class PiEnvironmentBuilder
{
    private static readonly HashSet<string> SafeHostAllowlist = new(StringComparer.OrdinalIgnoreCase)
    {
        "PATH",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "TZ",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "USER",
        "LOGNAME",
    };

    /// <summary>
    /// Builds an isolated child environment for a Pi RPC process. Ambient credentials such as
    /// <c>OPENAI_API_KEY</c>, <c>ANTHROPIC_API_KEY</c>, <c>OPENROUTER_API_KEY</c>, <c>GEMINI_API_KEY</c>,
    /// <c>PI_API_KEY</c>, <c>GH_TOKEN</c>, and <c>AWS_SECRET_ACCESS_KEY</c> are never inherited.
    /// </summary>
    public static IReadOnlyDictionary<string, string> BuildIsolatedEnvironment(
        ProviderInstanceId providerInstanceId,
        string? instanceStateDirectory = null,
        GrantId? grantRef = null,
        string? environmentRef = null,
        IReadOnlyDictionary<string, string>? explicitOverrides = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId.Value);

        var env = new Dictionary<string, string>(StringComparer.Ordinal);

        if (hostEnvironment is not null)
        {
            foreach (var (key, value) in hostEnvironment)
            {
                if (SafeHostAllowlist.Contains(key) && !string.IsNullOrEmpty(value))
                {
                    env[key] = value;
                }
            }
        }
        else
        {
            foreach (var key in SafeHostAllowlist)
            {
                var value = Environment.GetEnvironmentVariable(key);
                if (!string.IsNullOrEmpty(value))
                {
                    env[key] = value;
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(instanceStateDirectory))
        {
            var sanitizedInstance = SanitizeSegment(providerInstanceId.Value);
            var instanceRoot = Path.Combine(Path.GetFullPath(instanceStateDirectory), sanitizedInstance);
            env["HOME"] = instanceRoot;
            env["XDG_CONFIG_HOME"] = Path.Combine(instanceRoot, "config");
            env["XDG_DATA_HOME"] = Path.Combine(instanceRoot, "data");
            env["XDG_CACHE_HOME"] = Path.Combine(instanceRoot, "cache");
            env["XDG_STATE_HOME"] = Path.Combine(instanceRoot, "state");
            env["PI_CONFIG_DIR"] = Path.Combine(instanceRoot, "config", "pi");
        }

        if (explicitOverrides is not null)
        {
            foreach (var (key, value) in explicitOverrides)
            {
                if (string.IsNullOrWhiteSpace(key))
                {
                    continue;
                }

                if (key.IndexOfAny(['\0', '\r', '\n', '=']) >= 0)
                {
                    throw new ArgumentException($"Environment override key '{key}' contains disallowed characters.", nameof(explicitOverrides));
                }

                if (value is null || value.Contains('\0'))
                {
                    throw new ArgumentException($"Environment override value for key '{key}' must not be null or contain NUL.", nameof(explicitOverrides));
                }

                env[key] = value;
            }
        }

        env["NOE_PROVIDER_INSTANCE_ID"] = providerInstanceId.Value;

        if (grantRef is { } grant)
        {
            env["NOE_GRANT_REF"] = grant.Value;
        }

        if (!string.IsNullOrWhiteSpace(environmentRef))
        {
            env["NOE_ENVIRONMENT_REF"] = environmentRef;
        }

        return env;
    }

    private static string SanitizeSegment(string value)
    {
        var sb = new StringBuilder(value.Length);
        foreach (var ch in value)
        {
            sb.Append(char.IsLetterOrDigit(ch) || ch is '-' or '_' ? ch : '_');
        }

        return sb.Length > 0 ? sb.ToString() : "default";
    }
}
