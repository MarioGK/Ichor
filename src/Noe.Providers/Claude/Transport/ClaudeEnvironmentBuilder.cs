using Noe.Primitives;

namespace Noe.Providers.Claude.Transport;

/// <summary>
/// Builds the complete child environment for a Claude CLI process. Only an allowlist of non-secret host variables is
/// inherited; ambient provider credentials (<c>ANTHROPIC_API_KEY</c>, <c>CLAUDE_CODE_OAUTH_TOKEN</c>,
/// <c>OPENAI_API_KEY</c>, cloud and forge tokens, …) never reach the child unless supplied through validated options.
/// </summary>
public static class ClaudeEnvironmentBuilder
{
    public const string ConfigDirVariable = "CLAUDE_CONFIG_DIR";
    public const string ApiKeyVariable = "ANTHROPIC_API_KEY";
    public const string OAuthTokenVariable = "CLAUDE_CODE_OAUTH_TOKEN";

    /// <summary>Host variables a child may inherit. Everything else is dropped.</summary>
    public static IReadOnlySet<string> InheritedHostVariables { get; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR", "TEMP", "TMP",
        "SYSTEMROOT", "COMSPEC", "PATHEXT", "USER", "LOGNAME", "SHELL",
    };

    /// <summary>Well-known credential variables that are always stripped from the host environment.</summary>
    public static IReadOnlySet<string> AmbientSecretVariables { get; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ApiKeyVariable, "ANTHROPIC_AUTH_TOKEN", OAuthTokenVariable, "CLAUDE_CODE_API_KEY", "OPENAI_API_KEY",
        "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "DEEPSEEK_API_KEY", "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AZURE_OPENAI_API_KEY", "GH_TOKEN",
        "GITHUB_TOKEN", "GITLAB_TOKEN", "NPM_TOKEN",
    };

    private static readonly HashSet<string> ReservedVariables = new(StringComparer.OrdinalIgnoreCase)
    {
        ConfigDirVariable, "NOE_PROVIDER_INSTANCE_ID", "NOE_GRANT_REF", "NOE_ENVIRONMENT_REF", "DISABLE_AUTOUPDATER",
    };

    /// <summary>
    /// Validates an explicit override. Credential-shaped names, reserved names, malformed names and NUL-bearing values
    /// are rejected: credentials must come through <see cref="ClaudeCodeProviderOptions.ApiKey"/> or
    /// <see cref="ClaudeCodeProviderOptions.OAuthToken"/>.
    /// </summary>
    public static void RequireSafeOverride(string key, string value)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(key);
        ArgumentNullException.ThrowIfNull(value);
        if (!(char.IsAsciiLetter(key[0]) || key[0] == '_') || !key.All(c => char.IsAsciiLetterOrDigit(c) || c == '_'))
            throw new ArgumentException($"Environment override name '{key}' is malformed.", nameof(key));
        if (AmbientSecretVariables.Contains(key) || ClaudeSecretRedactor.IsSecretName(key))
            throw new ArgumentException(
                $"Environment override '{key}' looks like a credential; pass credentials through the dedicated validated options.",
                nameof(key));
        if (ReservedVariables.Contains(key))
            throw new ArgumentException($"Environment override '{key}' is reserved.", nameof(key));
        if (value.Contains('\0', StringComparison.Ordinal))
            throw new ArgumentException($"Environment override '{key}' contains NUL.", nameof(value));
    }

    /// <summary>
    /// Builds the isolated environment for one child process. <c>CLAUDE_CONFIG_DIR</c> is always set, to
    /// <paramref name="configDirectory"/> (the adapter's prepared per-instance directory) or else to
    /// <see cref="ClaudeCodeProviderOptions.ConfigDirectory"/>; with neither, the build fails rather than letting the CLI
    /// fall back to the host's <c>$HOME/.claude</c> (its logins, settings and MCP servers).
    /// </summary>
    public static IReadOnlyDictionary<string, string> Build(
        ClaudeCodeProviderOptions options,
        GrantId? grantRef = null,
        string? environmentRef = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null,
        string? configDirectory = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        var env = new Dictionary<string, string>(StringComparer.Ordinal);

        if (hostEnvironment is not null)
        {
            foreach (var (key, value) in hostEnvironment)
                if (InheritedHostVariables.Contains(key) && !string.IsNullOrEmpty(value))
                    env[key] = value;
        }
        else
        {
            foreach (var key in InheritedHostVariables)
                if (Environment.GetEnvironmentVariable(key) is { Length: > 0 } value)
                    env[key] = value;
        }

        if (options.EnvironmentOverrides is not null)
        {
            foreach (var (key, value) in options.EnvironmentOverrides)
            {
                RequireSafeOverride(key, value);
                env[key] = value;
            }
        }

        string isolatedConfig = configDirectory ?? options.ConfigDirectory ?? throw new InvalidOperationException(
            "An isolated CLAUDE_CONFIG_DIR is required: the Claude CLI must never fall back to the host's ~/.claude.");
        env[ConfigDirVariable] = Path.GetFullPath(ClaudeArgumentGuard.RequireAbsolutePath(isolatedConfig, nameof(configDirectory)));
        if (options.ApiKey is not null)
            env[ApiKeyVariable] = ClaudeArgumentGuard.RequireCredential(options.ApiKey, nameof(options.ApiKey));
        if (options.OAuthToken is not null)
            env[OAuthTokenVariable] = ClaudeArgumentGuard.RequireCredential(options.OAuthToken, nameof(options.OAuthToken));

        // A CLI that updates itself mid-flight would silently leave the verified-version allowlist.
        env["DISABLE_AUTOUPDATER"] = "1";
        env["NOE_PROVIDER_INSTANCE_ID"] = options.InstanceId.Value;
        if (grantRef is { } grant)
            env["NOE_GRANT_REF"] = grant.Value;
        if (!string.IsNullOrWhiteSpace(environmentRef))
            env["NOE_ENVIRONMENT_REF"] = environmentRef;
        return env;
    }

    /// <summary>Renders an environment with every secret-shaped value redacted.</summary>
    public static string Describe(IReadOnlyDictionary<string, string> environment)
    {
        ArgumentNullException.ThrowIfNull(environment);
        return string.Join(", ", environment.Keys.Order(StringComparer.Ordinal).Select(key =>
            key + "=" + (AmbientSecretVariables.Contains(key) || ClaudeSecretRedactor.IsSecretName(key)
                ? ClaudeSecretRedactor.Redacted
                : environment[key])));
    }
}
