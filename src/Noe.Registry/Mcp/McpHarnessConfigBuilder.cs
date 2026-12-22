using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Noe.Contracts.Providers;

namespace Noe.Registry.Mcp;

/// <summary>
/// Materializes harness-specific MCP configuration documents (Claude/Antigravity/Pi/DirectApi JSON,
/// OpenCode JSON, and Codex TOML) with ephemeral secret expansion.
/// </summary>
internal static partial class McpHarnessConfigBuilder
{
    private static readonly JsonSerializerOptions IndentedJsonOptions = new() { WriteIndented = true };

    [GeneratedRegex(@"\$\{secret:([A-Za-z0-9._:/-]+)\}", RegexOptions.CultureInvariant)]
    private static partial Regex SecretRefTokenRegex();

    private sealed record MaterializedServer(
        McpServerRecord Server,
        IReadOnlyDictionary<string, string> Env,
        IReadOnlyDictionary<string, string> Headers);

    public static async ValueTask<McpHarnessConfig> BuildAsync(
        HarnessParity harness,
        IReadOnlyList<McpServerRecord> servers,
        McpCompatibilityMatrix compatibilityMatrix,
        ISecretGrantResolver secretResolver,
        McpCompatibilityContext? compatibilityContext = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(servers);
        ArgumentNullException.ThrowIfNull(compatibilityMatrix);
        ArgumentNullException.ThrowIfNull(secretResolver);

        var warnings = new List<McpDiagnostic>();
        var materialized = new List<MaterializedServer>(servers.Count);

        foreach (var server in servers.Where(static s => s.Enabled).OrderBy(static s => s.Name, StringComparer.Ordinal))
        {
            var compat = compatibilityMatrix.Evaluate(server, harness, compatibilityContext);
            if (compat.Status == McpCompatibilityStatus.Unsupported)
            {
                warnings.Add(new McpDiagnostic("unsupported_harness_transport", compat.Reason ?? $"Unsupported on {harness}.", server.Name));
                continue;
            }

            if (compat.Status == McpCompatibilityStatus.Degraded && compat.Reason is not null)
            {
                warnings.Add(new McpDiagnostic("degraded_harness_transport", compat.Reason, server.Name));
            }

            var env = await ExpandDictionaryAsync(server.Env, server, secretResolver, warnings, "env", ct).ConfigureAwait(false);
            var headers = await ExpandDictionaryAsync(server.Headers, server, secretResolver, warnings, "headers", ct).ConfigureAwait(false);
            materialized.Add(new MaterializedServer(server, env, headers));
        }

        return harness switch
        {
            HarnessParity.ClaudeCode => BuildJsonServerMapConfig(harness, "claude-mcp-config", ".mcp.json", "mcpServers", materialized, warnings, includeType: true),
            HarnessParity.OpenCodeV1 => BuildOpenCodeConfig(harness, materialized, warnings),
            HarnessParity.OpenCodeV2 => BuildOpenCodeConfig(harness, materialized, warnings),
            HarnessParity.Codex => BuildCodexTomlConfig(materialized, warnings),
            HarnessParity.Antigravity => BuildJsonServerMapConfig(harness, "antigravity-cli-disabled", ".antigravity/mcp.json", "mcpServers", materialized, warnings, includeType: true),
            HarnessParity.Pi => BuildJsonServerMapConfig(harness, "pi-extension-config", ".pi/mcp-extension.json", "servers", materialized, warnings, includeType: true),
            HarnessParity.DirectApi => BuildJsonServerMapConfig(harness, "direct-api-inproc", "inproc://noe/mcp.json", "mcpServers", materialized, warnings, includeType: true),
            _ => throw new ArgumentOutOfRangeException(nameof(harness), harness, "Unknown harness parity entry.")
        };
    }

    private static async ValueTask<IReadOnlyDictionary<string, string>> ExpandDictionaryAsync(
        IReadOnlyDictionary<string, string> source,
        McpServerRecord server,
        ISecretGrantResolver resolver,
        List<McpDiagnostic> warnings,
        string sectionName,
        CancellationToken ct)
    {
        if (source.Count == 0)
        {
            return new Dictionary<string, string>(StringComparer.Ordinal);
        }

        var result = new Dictionary<string, string>(source.Count, StringComparer.Ordinal);
        var resolvedCache = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in source)
        {
            var matches = SecretRefTokenRegex().Matches(value);
            if (matches.Count == 0)
            {
                result[key] = value;
                continue;
            }

            var sb = new StringBuilder(value.Length);
            int cursor = 0;
            bool failed = false;
            foreach (Match match in matches)
            {
                sb.Append(value, cursor, match.Index - cursor);
                var secretKey = match.Groups[1].Value;
                if (!resolvedCache.TryGetValue(secretKey, out var resolved))
                {
                    resolved = await resolver.ResolveSecretAsync(match.Value, server, ct).ConfigureAwait(false)
                        ?? await resolver.ResolveSecretAsync(secretKey, server, ct).ConfigureAwait(false);
                    if (resolved is null)
                    {
                        warnings.Add(new McpDiagnostic(
                            "missing_secret_grant",
                            $"Secret reference for '{sectionName}.{key}' could not be resolved during materialization.",
                            server.Name,
                            $"{sectionName}.{key}"));
                        failed = true;
                        break;
                    }

                    if (ContainsControlCharacter(resolved))
                    {
                        warnings.Add(new McpDiagnostic(
                            "invalid_resolved_secret",
                            $"Resolved secret for '{sectionName}.{key}' contained disallowed control characters.",
                            server.Name,
                            $"{sectionName}.{key}"));
                        failed = true;
                        break;
                    }

                    resolvedCache[secretKey] = resolved;
                }

                sb.Append(resolved);
                cursor = match.Index + match.Length;
            }

            if (!failed)
            {
                sb.Append(value, cursor, value.Length - cursor);
                result[key] = sb.ToString();
            }
        }

        return result;
    }

    private static bool ContainsControlCharacter(string value)
    {
        foreach (char ch in value)
        {
            if (ch < 0x20 || ch == 0x7F)
            {
                return true;
            }
        }

        return false;
    }

    private static McpHarnessConfig BuildJsonServerMapConfig(
        HarnessParity harness,
        string format,
        string targetPath,
        string rootKey,
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings,
        bool includeType)
    {
        var serverMap = new JsonObject();
        foreach (var item in servers)
        {
            var s = item.Server;
            var obj = new JsonObject();
            if (includeType)
            {
                obj["type"] = s.Transport switch
                {
                    McpTransportKind.Stdio => "stdio",
                    McpTransportKind.StreamableHttp => "http",
                    McpTransportKind.Sse => "sse",
                    _ => "stdio"
                };
            }

            if (s.Transport == McpTransportKind.Stdio)
            {
                obj["command"] = s.Command;
                if (s.Args.Length > 0)
                {
                    var argsArr = new JsonArray();
                    foreach (var arg in s.Args)
                    {
                        argsArr.Add(arg);
                    }

                    obj["args"] = argsArr;
                }

                if (!string.IsNullOrEmpty(s.Cwd))
                {
                    obj["cwd"] = s.Cwd;
                }

                if (item.Env.Count > 0)
                {
                    obj["env"] = ToJsonObject(item.Env);
                }
            }
            else
            {
                obj["url"] = s.Url;
                if (item.Headers.Count > 0)
                {
                    obj["headers"] = ToJsonObject(item.Headers);
                }
            }

            serverMap[s.Name] = obj;
        }

        var root = new JsonObject { [rootKey] = serverMap };
        var content = root.ToJsonString(IndentedJsonOptions);
        return new McpHarnessConfig(harness, format, targetPath, content, warnings);
    }

    private static McpHarnessConfig BuildOpenCodeConfig(
        HarnessParity harness,
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings)
    {
        var mcpMap = new JsonObject();
        foreach (var item in servers)
        {
            var s = item.Server;
            var obj = new JsonObject
            {
                ["type"] = "remote",
                ["url"] = s.Url,
                ["enabled"] = s.Enabled
            };

            if (item.Headers.Count > 0)
            {
                obj["headers"] = ToJsonObject(item.Headers);
            }

            mcpMap[s.Name] = obj;
        }

        var root = new JsonObject { ["mcp"] = mcpMap };
        var content = root.ToJsonString(IndentedJsonOptions);
        return new McpHarnessConfig(harness, "opencode-json", "opencode.json", content, warnings);
    }

    private static McpHarnessConfig BuildCodexTomlConfig(
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings)
    {
        var sb = new StringBuilder();
        foreach (var item in servers)
        {
            var s = item.Server;
            sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine("]");
            if (s.Transport == McpTransportKind.Stdio)
            {
                sb.Append("command = ").AppendLine(FormatTomlString(s.Command ?? string.Empty));
                if (s.Args.Length > 0)
                {
                    sb.Append("args = [")
                      .Append(string.Join(", ", s.Args.Select(FormatTomlString)))
                      .AppendLine("]");
                }

                if (item.Env.Count > 0)
                {
                    sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine(".env]");
                    foreach (var (k, v) in item.Env.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
                    {
                        sb.Append(FormatTomlKey(k)).Append(" = ").AppendLine(FormatTomlString(v));
                    }
                }
            }
            else
            {
                sb.Append("url = ").AppendLine(FormatTomlString(s.Url ?? string.Empty));
                if (item.Headers.Count > 0)
                {
                    sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine(".http_headers]");
                    foreach (var (k, v) in item.Headers.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
                    {
                        sb.Append(FormatTomlKey(k)).Append(" = ").AppendLine(FormatTomlString(v));
                    }
                }
            }

            sb.AppendLine();
        }

        return new McpHarnessConfig(HarnessParity.Codex, "codex-config-toml", "CODEX_HOME/config.toml", sb.ToString(), warnings);
    }

    private static JsonObject ToJsonObject(IReadOnlyDictionary<string, string> dict)
    {
        var obj = new JsonObject();
        foreach (var (k, v) in dict.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
        {
            obj[k] = v;
        }

        return obj;
    }

    private static string FormatTomlString(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (char ch in value)
        {
            switch (ch)
            {
                case '\\': sb.Append(@"\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\b': sb.Append(@"\b"); break;
                case '\t': sb.Append(@"\t"); break;
                case '\n': sb.Append(@"\n"); break;
                case '\f': sb.Append(@"\f"); break;
                case '\r': sb.Append(@"\r"); break;
                default:
                    if (ch < 0x20 || ch == 0x7F)
                    {
                        sb.Append(@"\u").Append(((int)ch).ToString("X4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(ch);
                    }
                    break;
            }
        }

        sb.Append('"');
        return sb.ToString();
    }

    private static string FormatTomlKey(string key)
    {
        foreach (char ch in key)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch is not ('_' or '-'))
            {
                return FormatTomlString(key);
            }
        }

        return key;
    }
}
