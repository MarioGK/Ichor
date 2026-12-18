using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi.Mcp;

/// <summary>Declares the <c>tool_search</c> and <c>tool_call</c> bridge tools exposed to Pi via its MCP extension.</summary>
public sealed record PiMcpToolBridgeConfig(
    [property: JsonPropertyName("enabled")] bool Enabled = true,
    [property: JsonPropertyName("toolSearch")] string ToolSearch = "tool_search",
    [property: JsonPropertyName("toolCall")] string ToolCall = "tool_call");

/// <summary>
/// A single pinned MCP server entry in the Pi extension manifest.
/// References credentials strictly via scoped <see cref="GrantId"/> or environment-variable names — never plaintext secrets.
/// </summary>
public sealed record PiMcpServerManifestEntry(
    [property: JsonPropertyName("serverId")] string ServerId,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("configDigest")] string ConfigDigest,
    [property: JsonPropertyName("grantRef")] string? GrantRef = null,
    [property: JsonPropertyName("environmentRef")] string? EnvironmentRef = null,
    [property: JsonPropertyName("credentialEnvVarRefs")] IReadOnlyList<string>? CredentialEnvVarRefs = null);

/// <summary>
/// Serializes the Pi MCP extension manifest (<c>tool_search</c>, <c>tool_call</c>, and pinned MCP server entries)
/// using scoped grant/environment references without ever embedding plaintext secrets in CLI args or config JSON.
/// </summary>
public sealed partial record PiMcpExtensionConfig(
    [property: JsonPropertyName("bridge")] PiMcpToolBridgeConfig Bridge,
    [property: JsonPropertyName("grantRef")] string? GrantRef,
    [property: JsonPropertyName("environmentRef")] string? EnvironmentRef,
    [property: JsonPropertyName("servers")] IReadOnlyList<PiMcpServerManifestEntry> Servers)
{
    public const string ConfigJsonEnvVar = "NOE_PI_MCP_CONFIG";
    public const string ConfigPathEnvVar = "NOE_PI_MCP_CONFIG_PATH";

    [GeneratedRegex(
        @"(sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._\-+/=]{8,})",
        RegexOptions.CultureInvariant)]
    private static partial Regex PlaintextSecretPattern();

    [GeneratedRegex(@"^[A-Z][A-Z0-9_]{1,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex SafeEnvVarNamePattern();

    /// <summary>Creates a <see cref="PiMcpExtensionConfig"/> from an <see cref="OpenSessionRequest"/>.</summary>
    public static PiMcpExtensionConfig FromOpenSessionRequest(
        OpenSessionRequest request,
        PiMcpToolBridgeConfig? bridge = null)
    {
        ArgumentNullException.ThrowIfNull(request);

        var grantRef = request.GrantRef?.Value;
        var envRef = string.IsNullOrWhiteSpace(request.EnvironmentRef) ? null : request.EnvironmentRef;
        var servers = request.McpServers
            .Select(pin => new PiMcpServerManifestEntry(
                ServerId: pin.ServerId.Value,
                Version: pin.Version,
                ConfigDigest: pin.ConfigDigest.Value,
                GrantRef: grantRef,
                EnvironmentRef: envRef,
                CredentialEnvVarRefs: grantRef is not null ? ["NOE_GRANT_REF"] : null))
            .ToArray();

        var config = new PiMcpExtensionConfig(
            Bridge: bridge ?? new PiMcpToolBridgeConfig(),
            GrantRef: grantRef,
            EnvironmentRef: envRef,
            Servers: servers);

        config.ValidateNoPlaintextSecrets();
        return config;
    }

    /// <summary>
    /// Validates that no field contains embedded plaintext secrets, authorization headers, or raw credential values.
    /// </summary>
    public void ValidateNoPlaintextSecrets()
    {
        ArgumentNullException.ThrowIfNull(Bridge);
        ArgumentNullException.ThrowIfNull(Servers);

        RejectIfSecret(Bridge.ToolSearch, nameof(Bridge.ToolSearch));
        RejectIfSecret(Bridge.ToolCall, nameof(Bridge.ToolCall));
        RejectIfSecret(GrantRef, nameof(GrantRef));
        RejectIfSecret(EnvironmentRef, nameof(EnvironmentRef));

        foreach (var server in Servers)
        {
            ArgumentNullException.ThrowIfNull(server);
            ArgumentException.ThrowIfNullOrWhiteSpace(server.ServerId, nameof(server.ServerId));
            ArgumentException.ThrowIfNullOrWhiteSpace(server.Version, nameof(server.Version));
            ArgumentException.ThrowIfNullOrWhiteSpace(server.ConfigDigest, nameof(server.ConfigDigest));

            RejectIfSecret(server.ServerId, nameof(server.ServerId));
            RejectIfSecret(server.Version, nameof(server.Version));
            RejectIfSecret(server.ConfigDigest, nameof(server.ConfigDigest));
            RejectIfSecret(server.GrantRef, nameof(server.GrantRef));
            RejectIfSecret(server.EnvironmentRef, nameof(server.EnvironmentRef));

            if (server.CredentialEnvVarRefs is not null)
            {
                foreach (var envVarName in server.CredentialEnvVarRefs)
                {
                    if (string.IsNullOrWhiteSpace(envVarName) || !SafeEnvVarNamePattern().IsMatch(envVarName))
                    {
                        throw new ArgumentException(
                            $"Credential reference '{envVarName}' must be an uppercase environment variable name, not a plaintext value.",
                            nameof(server.CredentialEnvVarRefs));
                    }
                }
            }
        }
    }

    /// <summary>Serializes the validated MCP extension manifest to compact UTF-8 JSON.</summary>
    public string SerializeManifestJson()
    {
        ValidateNoPlaintextSecrets();
        return JsonSerializer.Serialize(this, PiRpcJson.CompactOptions);
    }

    /// <summary>
    /// Produces isolated environment entries for passing the MCP extension manifest without placing
    /// secrets or manifest payloads in command-line arguments.
    /// </summary>
    public IReadOnlyDictionary<string, string> ToEnvironmentVariables(string? configFilePath = null)
    {
        ValidateNoPlaintextSecrets();

        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!string.IsNullOrWhiteSpace(configFilePath))
        {
            env[ConfigPathEnvVar] = PiArgumentGuard.RequireSafePath(configFilePath, nameof(configFilePath));
        }
        else
        {
            env[ConfigJsonEnvVar] = SerializeManifestJson();
        }

        if (!string.IsNullOrWhiteSpace(GrantRef))
        {
            env["NOE_GRANT_REF"] = GrantRef;
        }

        if (!string.IsNullOrWhiteSpace(EnvironmentRef))
        {
            env["NOE_ENVIRONMENT_REF"] = EnvironmentRef;
        }

        return env;
    }

    /// <summary>
    /// Builds safe CLI arguments for loading the Pi extension script (never embedding secrets or config JSON in argv).
    /// </summary>
    public IReadOnlyList<string> ToExtensionArguments(string? extensionPath)
    {
        ValidateNoPlaintextSecrets();

        if (string.IsNullOrWhiteSpace(extensionPath))
        {
            return [];
        }

        var safePath = PiArgumentGuard.RequireSafePath(extensionPath, nameof(extensionPath));
        RejectIfSecret(safePath, nameof(extensionPath));
        return ["--extension", safePath];
    }

    private static void RejectIfSecret(string? value, string fieldName)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return;
        }

        if (PlaintextSecretPattern().IsMatch(value))
        {
            throw new ArgumentException(
                $"Field '{fieldName}' must not contain plaintext secrets or tokens; use scoped grant/environment references instead.",
                fieldName);
        }

        if (value.Contains("api_key=", StringComparison.OrdinalIgnoreCase)
            || value.Contains("apikey=", StringComparison.OrdinalIgnoreCase)
            || value.Contains("password=", StringComparison.OrdinalIgnoreCase)
            || value.Contains("secret=", StringComparison.OrdinalIgnoreCase)
            || value.Contains("token=", StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException(
                $"Field '{fieldName}' appears to embed a raw credential assignment; use scoped grant/environment references instead.",
                fieldName);
        }
    }
}
