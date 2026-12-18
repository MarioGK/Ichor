using System.Text;
using Noe.Primitives;

namespace Noe.Provider.Antigravity.Transport;

/// <summary>An isolated per-instance environment whose every state path lives under <see cref="InstanceRoot"/>.</summary>
public sealed record AntigravityIsolatedEnvironment(
    string InstanceRoot,
    IReadOnlyDictionary<string, string> Variables,
    IReadOnlyList<string> StateDirectories);

/// <summary>
/// Builds the child environment for <c>agy acp</c>. Starts from an empty environment, copies only a small allowlist
/// of non-secret host variables, and points every state location (HOME, GEMINI_HOME, ANTIGRAVITY_HOME, XDG, TMPDIR)
/// inside <c>StateRoot/&lt;instance&gt;</c>. Ambient credentials (<c>GEMINI_API_KEY</c>, <c>GOOGLE_API_KEY</c>,
/// <c>GOOGLE_APPLICATION_CREDENTIALS</c>, forge tokens, ...) and the host's own Antigravity profile are never inherited,
/// so one instance can neither use nor grow another account's state.
/// </summary>
public static class AntigravityEnvironmentBuilder
{
    private static readonly string[] HostAllowlist =
    [
        "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "USER", "LOGNAME",
        "SSL_CERT_FILE", "SSL_CERT_DIR", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR",
    ];

    /// <summary>Keys the builder owns; explicit overrides may not redirect them outside the state root.</summary>
    public static IReadOnlySet<string> ReservedKeys { get; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
        "GEMINI_HOME", "ANTIGRAVITY_HOME", "TMPDIR", "TMP", "TEMP",
        "NOE_PROVIDER_INSTANCE_ID",
    };

    public static AntigravityIsolatedEnvironment Build(
        ProviderInstanceId instanceId,
        string? stateRoot,
        IReadOnlyDictionary<string, string>? explicitOverrides = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(instanceId.Value);
        if (string.IsNullOrWhiteSpace(stateRoot))
            throw new ArgumentException("Antigravity StateRoot is required so instance state never touches the host profile.", nameof(stateRoot));
        if (!Path.IsPathFullyQualified(stateRoot))
            throw new ArgumentException($"Antigravity StateRoot must be an absolute path: '{stateRoot}'.", nameof(stateRoot));

        var root = Path.GetFullPath(stateRoot);
        var instanceRoot = Path.GetFullPath(Path.Combine(root, SanitizeSegment(instanceId.Value)));
        if (!IsWithin(instanceRoot, root))
            throw new ArgumentException("Instance state directory escapes the configured StateRoot.", nameof(instanceId));

        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var key in HostAllowlist)
        {
            string? value = hostEnvironment is not null
                ? (hostEnvironment.TryGetValue(key, out var v) ? v : null)
                : Environment.GetEnvironmentVariable(key);
            if (!string.IsNullOrEmpty(value))
                env[key] = value;
        }

        var home = Path.Combine(instanceRoot, "home");
        var tmp = Path.Combine(instanceRoot, "tmp");
        var paths = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["HOME"] = home,
            ["XDG_CONFIG_HOME"] = Path.Combine(instanceRoot, "config"),
            ["XDG_DATA_HOME"] = Path.Combine(instanceRoot, "data"),
            ["XDG_CACHE_HOME"] = Path.Combine(instanceRoot, "cache"),
            ["XDG_STATE_HOME"] = Path.Combine(instanceRoot, "state"),
            ["GEMINI_HOME"] = Path.Combine(instanceRoot, "gemini"),
            ["ANTIGRAVITY_HOME"] = Path.Combine(instanceRoot, "antigravity"),
            ["TMPDIR"] = tmp,
            ["TMP"] = tmp,
            ["TEMP"] = tmp,
        };
        if (OperatingSystem.IsWindows())
        {
            paths["USERPROFILE"] = home;
            paths["APPDATA"] = Path.Combine(instanceRoot, "appdata", "roaming");
            paths["LOCALAPPDATA"] = Path.Combine(instanceRoot, "appdata", "local");
        }

        foreach (var (key, value) in paths)
            env[key] = value;

        if (explicitOverrides is not null)
        {
            foreach (var (key, value) in explicitOverrides)
            {
                if (string.IsNullOrWhiteSpace(key) || key.Contains('=', StringComparison.Ordinal) || key.Contains('\0', StringComparison.Ordinal))
                    throw new ArgumentException($"Invalid environment override key '{key}'.", nameof(explicitOverrides));
                if (ReservedKeys.Contains(key))
                    throw new ArgumentException($"Environment override '{key}' is reserved: Antigravity state must stay inside StateRoot.", nameof(explicitOverrides));
                if (value.Contains('\0', StringComparison.Ordinal))
                    throw new ArgumentException($"Environment override '{key}' contains a NUL character.", nameof(explicitOverrides));
                env[key] = value;
            }
        }

        env["NOE_PROVIDER_INSTANCE_ID"] = instanceId.Value;

        var directories = paths.Values.Distinct(StringComparer.Ordinal).Prepend(instanceRoot).ToArray();
        return new AntigravityIsolatedEnvironment(instanceRoot, env, directories);
    }

    internal static bool IsWithin(string candidate, string root)
    {
        var normalizedRoot = Path.TrimEndingDirectorySeparator(root);
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        return candidate.Length > normalizedRoot.Length
            && candidate.StartsWith(normalizedRoot, comparison)
            && (candidate[normalizedRoot.Length] == Path.DirectorySeparatorChar || candidate[normalizedRoot.Length] == Path.AltDirectorySeparatorChar);
    }

    private static string SanitizeSegment(string value)
    {
        var sb = new StringBuilder(value.Length);
        foreach (var ch in value)
            sb.Append(char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' ? ch : '_');
        var segment = sb.ToString().Trim('_');
        return segment.Length > 0 ? segment : "default";
    }
}

/// <summary>
/// Validates CLI arguments passed via <see cref="System.Diagnostics.ProcessStartInfo.ArgumentList"/> (never a shell):
/// no control characters, and no leading <c>-</c> where a value or path is expected.
/// </summary>
public static class AntigravityArgumentGuard
{
    public static string RequireSafePath(string path, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, paramName);
        if (path.IndexOfAny(['\0', '\r', '\n']) >= 0)
            throw new ArgumentException("Path contains disallowed control characters.", paramName);
        if (path.StartsWith('-'))
            throw new ArgumentException($"Path '{path}' must not start with '-' (option injection).", paramName);
        return path;
    }

    public static string RequireSafeToken(string token, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(token, paramName);
        if (token.IndexOfAny(['\0', '\r', '\n']) >= 0)
            throw new ArgumentException("Argument contains disallowed control characters.", paramName);
        return token;
    }
}
