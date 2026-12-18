using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Providers.Codex.Transport;

/// <summary>
/// Validates CLI arguments passed through <see cref="System.Diagnostics.ProcessStartInfo.ArgumentList"/>
/// to prevent option injection (leading-<c>-</c>) and control-character smuggling.
/// </summary>
public static class CodexArgumentGuard
{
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

    public static string RequireSafeBinary(string binaryPath, string paramName = "binaryPath") =>
        RequireSafePath(binaryPath, paramName);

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
/// Builds strictly isolated environment dictionaries for Codex app-server child processes.
/// Ambient credentials are stripped unless explicitly granted by name, and <c>CODEX_HOME</c>
/// is isolated per sandbox or workspace when configured.
/// </summary>
public static class CodexEnvironmentBuilder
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
    /// Builds an isolated child environment for a Codex process. Ambient secrets such as
    /// <c>OPENAI_API_KEY</c>, <c>CODEX_API_KEY</c>, <c>ANTHROPIC_API_KEY</c>, <c>GH_TOKEN</c>,
    /// and <c>AWS_SECRET_ACCESS_KEY</c> are stripped unless explicitly named in
    /// <paramref name="allowedAmbientKeys"/>.
    /// </summary>
    public static IReadOnlyDictionary<string, string> BuildIsolatedEnvironment(
        ProviderInstanceId providerInstanceId,
        string? codexHomeRoot = null,
        string? workspacePath = null,
        SandboxId? sandboxId = null,
        GrantId? grantRef = null,
        string? environmentRef = null,
        IReadOnlyList<string>? allowedAmbientKeys = null,
        IReadOnlyDictionary<string, string>? explicitOverrides = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId.Value);

        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        var grantedAmbient = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (allowedAmbientKeys is not null)
        {
            foreach (var key in allowedAmbientKeys)
            {
                if (string.IsNullOrWhiteSpace(key) || key.IndexOfAny(['\0', '\r', '\n', '=']) >= 0)
                {
                    throw new ArgumentException("Invalid ambient environment variable name.", nameof(allowedAmbientKeys));
                }

                grantedAmbient.Add(key);
            }
        }

        if (hostEnvironment is not null)
        {
            foreach (var (key, value) in hostEnvironment)
            {
                if ((SafeHostAllowlist.Contains(key) || grantedAmbient.Contains(key))
                    && !string.IsNullOrEmpty(value)
                    && value.IndexOf('\0') < 0)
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
                if (!string.IsNullOrEmpty(value) && value.IndexOf('\0') < 0)
                {
                    env[key] = value;
                }
            }

            foreach (var key in grantedAmbient)
            {
                var value = Environment.GetEnvironmentVariable(key);
                if (!string.IsNullOrEmpty(value) && value.IndexOf('\0') < 0)
                {
                    env[key] = value;
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(codexHomeRoot))
        {
            var isolatedRoot = ResolveIsolatedCodexHome(codexHomeRoot, providerInstanceId, workspacePath, sandboxId);
            env["CODEX_HOME"] = isolatedRoot;
            env["HOME"] = isolatedRoot;
            env["XDG_CONFIG_HOME"] = Path.Combine(isolatedRoot, "config");
            env["XDG_DATA_HOME"] = Path.Combine(isolatedRoot, "data");
            env["XDG_CACHE_HOME"] = Path.Combine(isolatedRoot, "cache");
            env["XDG_STATE_HOME"] = Path.Combine(isolatedRoot, "state");
        }

        if (explicitOverrides is not null)
        {
            foreach (var (key, value) in explicitOverrides)
            {
                if (string.IsNullOrWhiteSpace(key) || key.IndexOfAny(['\0', '\r', '\n', '=']) >= 0)
                {
                    throw new ArgumentException("Invalid environment override variable name.", nameof(explicitOverrides));
                }

                if (value is null || value.IndexOf('\0') >= 0)
                {
                    throw new ArgumentException($"Invalid value for environment override '{key}'.", nameof(explicitOverrides));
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

    public static string ResolveIsolatedCodexHome(
        string codexHomeRoot,
        ProviderInstanceId providerInstanceId,
        string? workspacePath,
        SandboxId? sandboxId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(codexHomeRoot);

        var root = Path.GetFullPath(codexHomeRoot);
        var instanceSegment = SanitizeSegment(providerInstanceId.Value);

        if (sandboxId is { } sandbox)
        {
            return Path.Combine(root, instanceSegment, "sandboxes", SanitizeSegment(sandbox.Value));
        }

        if (!string.IsNullOrWhiteSpace(workspacePath))
        {
            var normalized = Path.GetFullPath(workspacePath);
            var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(normalized)))[..16];
            return Path.Combine(root, instanceSegment, "workspaces", hash);
        }

        return Path.Combine(root, instanceSegment);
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
