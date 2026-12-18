using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Noe.Registry.Mcp;

/// <summary>
/// Parsed JSON payload returned by <see cref="IMcpUpstreamAdapter.ParseConfig"/>.
/// </summary>
public sealed record UpstreamMcpConfigDocument(
    string Flavor,
    string RootKey,
    IReadOnlyList<UpstreamMcpServerEntry> Entries,
    IReadOnlyList<McpRejectedImportEntry> SkippedEntries);

/// <summary>
/// Normalized raw server entry produced by <see cref="IMcpUpstreamAdapter.ParseConfig"/> prior to vault validation.
/// </summary>
public sealed record UpstreamMcpServerEntry(
    string Name,
    McpTransportKind Transport,
    string? Command,
    IReadOnlyList<string> Args,
    string? Cwd,
    IReadOnlyDictionary<string, string> Env,
    string? Url,
    IReadOnlyDictionary<string, string> Headers,
    McpOAuthConfig? OAuth,
    IReadOnlyList<string> HiddenTools,
    string? SourcePath)
{
    /// <inheritdoc />
    public override string ToString()
    {
        var sb = new StringBuilder();
        sb.Append("UpstreamMcpServerEntry { Name = ").Append(Name);
        sb.Append(", Transport = ").Append(Transport);

        if (!string.IsNullOrEmpty(Command))
        {
            sb.Append(", Command = ").Append(McpRedactionHelper.RedactValue("command", Command));
        }

        if (Args.Count > 0)
        {
            sb.Append(", ArgsCount = ").Append(Args.Count);
        }

        if (!string.IsNullOrEmpty(Url))
        {
            sb.Append(", Url = ").Append(McpRedactionHelper.StripQueryAndUserInfo(Url));
        }

        if (Env.Count > 0)
        {
            sb.Append(", EnvKeys = [").Append(string.Join(", ", Env.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (Headers.Count > 0)
        {
            sb.Append(", HeaderNames = [").Append(string.Join(", ", Headers.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (HiddenTools.Count > 0)
        {
            sb.Append(", HiddenToolsCount = ").Append(HiddenTools.Count);
        }

        if (OAuth is not null)
        {
            sb.Append(", OAuth = ").Append(OAuth);
        }

        sb.Append(" }");
        return sb.ToString();
    }
}

/// <summary>
/// Clean public adapter seam matching C08e's <c>CodeAlta.Plugin.Mcp.NoeAdapters</c> contracts without
/// introducing a direct project reference, <c>InternalsVisibleTo</c>, or reflection.
/// </summary>
public interface IMcpUpstreamAdapter
{
    UpstreamMcpConfigDocument ParseConfig(string json, McpScope scope, string sourcePath);

    bool IsValidHttpHeaderName(string headerName);

    string RedactValue(string? key, string? value);

    string? RedactUrl(string? url);

    IReadOnlyList<string> RedactArguments(IReadOnlyList<string> arguments);

    string SanitizeAliasPart(string value);

    JsonElement CompactSchemaToBudget(JsonElement schema, int maxBytes);

    JsonObject? AttachTraceContext(
        JsonObject? existingMeta = null,
        string? traceParent = null,
        string? traceState = null,
        bool overwrite = false);
}

/// <summary>
/// Standalone default implementation of <see cref="IMcpUpstreamAdapter"/> with zero dependency on
/// <c>CodeAlta.Plugin.Mcp</c> internals.
/// </summary>
public sealed class StandaloneMcpUpstreamAdapter : IMcpUpstreamAdapter
{
    public const int DefaultMaxProxySchemaBytes = 8 * 1024;
    private const string MinimalFallbackSchemaJson = """{"type":"object","additionalProperties":true,"x-noe-truncated":true}""";

    public static StandaloneMcpUpstreamAdapter Default { get; } = new();

    public UpstreamMcpConfigDocument ParseConfig(string json, McpScope scope, string sourcePath)
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        using var doc = JsonDocument.Parse(json, new JsonDocumentOptions
        {
            CommentHandling = JsonCommentHandling.Skip,
            AllowTrailingCommas = true,
            AllowDuplicateProperties = false
        });

        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidDataException("MCP configuration root must be a JSON object.");
        }

        string flavor;
        string rootKey;
        JsonElement mapElement;

        if (root.TryGetProperty("mcpServers", out var mcpServersProp))
        {
            if (mcpServersProp.ValueKind != JsonValueKind.Object)
            {
                throw new InvalidDataException("'mcpServers' must be a JSON object.");
            }

            flavor = "standard";
            rootKey = "mcpServers";
            mapElement = mcpServersProp;
        }
        else if (root.TryGetProperty("servers", out var serversProp))
        {
            if (serversProp.ValueKind != JsonValueKind.Object)
            {
                throw new InvalidDataException("'servers' must be a JSON object.");
            }

            flavor = "vscode";
            rootKey = "servers";
            mapElement = serversProp;
        }
        else
        {
            throw new InvalidDataException("MCP configuration must contain an 'mcpServers' or 'servers' object.");
        }

        var entries = new List<UpstreamMcpServerEntry>();
        var skipped = new List<McpRejectedImportEntry>();

        foreach (var prop in mapElement.EnumerateObject())
        {
            var serverName = prop.Name;
            if (string.IsNullOrWhiteSpace(serverName))
            {
                skipped.Add(new McpRejectedImportEntry("<empty>", "invalid_server_name", "Server name cannot be empty."));
                continue;
            }

            if (prop.Value.ValueKind != JsonValueKind.Object)
            {
                skipped.Add(new McpRejectedImportEntry(serverName, "invalid_entry", "Server definition must be a JSON object."));
                continue;
            }

            var obj = prop.Value;
            if (obj.TryGetProperty("envFile", out _))
            {
                skipped.Add(new McpRejectedImportEntry(serverName, "unsupported_env_file", "Loading variables from 'envFile' is not supported."));
                continue;
            }

            if (!TryReadEntry(serverName, obj, sourcePath, out var entry, out var declaredFlavor, out var error))
            {
                skipped.Add(error!);
                continue;
            }

            if (declaredFlavor is not null && flavor == "standard")
            {
                flavor = declaredFlavor;
            }

            entries.Add(entry!);
        }

        return new UpstreamMcpConfigDocument(flavor, rootKey, entries, skipped);
    }

    public bool IsValidHttpHeaderName(string headerName) => McpSecretValidator.IsValidHttpHeaderName(headerName);

    public string RedactValue(string? key, string? value) => McpRedactionHelper.RedactValue(key, value);

    public string? RedactUrl(string? url) => McpRedactionHelper.StripQueryAndUserInfo(url);

    public IReadOnlyList<string> RedactArguments(IReadOnlyList<string> arguments)
    {
        ArgumentNullException.ThrowIfNull(arguments);
        if (arguments.Count == 0)
        {
            return [];
        }

        var redacted = new string[arguments.Count];
        bool redactNext = false;
        bool redactHeaderNext = false;
        for (int i = 0; i < arguments.Count; i++)
        {
            var arg = arguments[i];
            if (redactNext)
            {
                redacted[i] = McpRedactionHelper.RedactedMarker;
                redactNext = false;
                continue;
            }

            if (redactHeaderNext)
            {
                redacted[i] = McpRedactionHelper.RedactHeaderArgument(arg);
                redactHeaderNext = false;
                continue;
            }

            if (McpRedactionHelper.IsHeaderFlag(arg))
            {
                redacted[i] = arg;
                redactHeaderNext = true;
                continue;
            }

            if (McpRedactionHelper.IsSecretFlag(arg))
            {
                redacted[i] = arg;
                redactNext = true;
                continue;
            }

            if (McpRedactionHelper.TryGetAttachedShortSecretFlag(arg, out var shortFlag, out _))
            {
                redacted[i] = $"{shortFlag}{McpRedactionHelper.RedactedMarker}";
                continue;
            }

            if (arg.StartsWith("--header:", StringComparison.OrdinalIgnoreCase))
            {
                redacted[i] = $"{arg[.."--header:".Length]}{McpRedactionHelper.RedactHeaderArgument(arg["--header:".Length..])}";
                continue;
            }

            if (arg.StartsWith("-H:", StringComparison.Ordinal))
            {
                redacted[i] = $"-H:{McpRedactionHelper.RedactHeaderArgument(arg[3..])}";
                continue;
            }

            if (arg.Length > 2 && arg.StartsWith("-H", StringComparison.Ordinal) && arg[2] != '=')
            {
                redacted[i] = $"-H{McpRedactionHelper.RedactHeaderArgument(arg[2..])}";
                continue;
            }

            int eq = arg.IndexOf('=');
            if (eq > 0 && arg.StartsWith('-'))
            {
                var flag = arg[..eq];
                var val = arg[(eq + 1)..];
                redacted[i] = McpRedactionHelper.IsHeaderFlag(flag)
                    ? $"{flag}={McpRedactionHelper.RedactHeaderArgument(val)}"
                    : McpRedactionHelper.IsSecretFlag(flag) || McpSecretValidator.LooksLikeRawCredential(val)
                        ? $"{flag}={McpRedactionHelper.RedactedMarker}"
                        : arg;
                continue;
            }

            redacted[i] = McpSecretValidator.LooksLikeRawCredential(arg) || McpSecretValidator.ContainsSecretTemplate(arg)
                ? McpRedactionHelper.RedactedMarker
                : arg;
        }

        return redacted;
    }

    public string SanitizeAliasPart(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        if (value.Length == 0)
        {
            return "unnamed";
        }

        var sb = new StringBuilder(value.Length);
        bool prevUnderscore = false;
        foreach (char ch in value)
        {
            if (char.IsAsciiLetterOrDigit(ch))
            {
                sb.Append(char.ToLowerInvariant(ch));
                prevUnderscore = false;
            }
            else if (!prevUnderscore)
            {
                sb.Append('_');
                prevUnderscore = true;
            }
        }

        var sanitized = sb.ToString().Trim('_');
        return sanitized.Length == 0 ? "unnamed" : sanitized;
    }

    public JsonElement CompactSchemaToBudget(JsonElement schema, int maxBytes)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxBytes, 2);

        if (schema.ValueKind != JsonValueKind.Object)
        {
            return FallbackSchema(maxBytes);
        }

        if (GetUtf8ByteCount(schema) <= maxBytes)
        {
            return schema.Clone();
        }

        var rootObj = JsonNode.Parse(schema.GetRawText())!.AsObject();

        // Pass 1: strip non-essential annotation keys and truncate verbose descriptions.
        StripAnnotations(rootObj, maxDescriptionLength: 120, removeDescriptions: false);
        rootObj["x-noe-truncated"] = true;
        if (GetUtf8ByteCount(rootObj) <= maxBytes)
        {
            return CloneNode(rootObj);
        }

        // Pass 2: remove all descriptions to preserve property names/types.
        StripAnnotations(rootObj, maxDescriptionLength: 0, removeDescriptions: true);
        int currentBytes = GetUtf8ByteCount(rootObj);
        if (currentBytes <= maxBytes)
        {
            return CloneNode(rootObj);
        }

        // Pass 3: progressively drop optional properties, keeping required properties first.
        if (rootObj["properties"] is JsonObject props)
        {
            var required = new HashSet<string>(StringComparer.Ordinal);
            if (rootObj["required"] is JsonArray reqArr)
            {
                foreach (var item in reqArr)
                {
                    if (item is JsonValue v && v.TryGetValue<string>(out var reqName))
                    {
                        required.Add(reqName);
                    }
                }
            }

            var optionalKeys = props
                .Select(static kvp => kvp.Key)
                .Where(k => !required.Contains(k))
                .OrderByDescending(static k => k.Length)
                .ThenByDescending(static k => k, StringComparer.Ordinal)
                .ToArray();

            int estimatedBytes = currentBytes;
            foreach (var key in optionalKeys)
            {
                var removed = props[key];
                props.Remove(key);
                int keyBytes = Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(key));
                int valueBytes = removed is null ? 4 : GetUtf8ByteCount(removed);
                estimatedBytes -= keyBytes + 1 + valueBytes + (props.Count > 0 ? 1 : 0);

                if (estimatedBytes <= maxBytes)
                {
                    int actualBytes = GetUtf8ByteCount(rootObj);
                    if (actualBytes <= maxBytes)
                    {
                        return CloneNode(rootObj);
                    }

                    estimatedBytes = actualBytes;
                }
            }

            // Pass 4: simplify remaining property schemas to bare { "type": ... } or {}.
            int pass4Bytes = GetUtf8ByteCount(rootObj);
            if (pass4Bytes <= maxBytes)
            {
                return CloneNode(rootObj);
            }

            foreach (var propKey in props.Select(static kvp => kvp.Key).ToArray())
            {
                if (props[propKey] is JsonObject propObj)
                {
                    int oldBytes = GetUtf8ByteCount(propObj);
                    var minimalProp = new JsonObject();
                    if (propObj["type"] is JsonNode typeNode)
                    {
                        minimalProp["type"] = typeNode.DeepClone();
                    }

                    int newBytes = GetUtf8ByteCount(minimalProp);
                    props[propKey] = minimalProp;
                    pass4Bytes -= oldBytes - newBytes;
                    if (pass4Bytes <= maxBytes)
                    {
                        int actualBytes = GetUtf8ByteCount(rootObj);
                        if (actualBytes <= maxBytes)
                        {
                            return CloneNode(rootObj);
                        }

                        pass4Bytes = actualBytes;
                    }
                }
            }
        }

        return FallbackSchema(maxBytes);
    }

    private static JsonElement FallbackSchema(int maxBytes) =>
        CloneJsonString(Encoding.UTF8.GetByteCount(MinimalFallbackSchemaJson) <= maxBytes ? MinimalFallbackSchemaJson : "{}");

    public JsonObject? AttachTraceContext(
        JsonObject? existingMeta = null,
        string? traceParent = null,
        string? traceState = null,
        bool overwrite = false)
    {
        JsonObject? cloned = existingMeta is null ? null : (JsonObject)existingMeta.DeepClone();

        if (!overwrite && cloned is not null &&
            cloned.TryGetPropertyValue("traceparent", out var existingTp) &&
            existingTp is JsonValue existingTpVal &&
            existingTpVal.TryGetValue<string>(out var existingTpStr) &&
            IsValidTraceParent(existingTpStr))
        {
            return cloned;
        }

        string? resolvedTraceParent;
        string? resolvedTraceState;
        if (!string.IsNullOrWhiteSpace(traceParent))
        {
            var trimmed = traceParent.Trim();
            if (!IsValidTraceParent(trimmed))
            {
                return cloned;
            }

            resolvedTraceParent = trimmed;
            resolvedTraceState = string.IsNullOrWhiteSpace(traceState) ? null : traceState.Trim();
        }
        else
        {
            var activity = Activity.Current;
            if (activity is not { IdFormat: ActivityIdFormat.W3C, Id: { Length: > 0 } currentId } ||
                !IsValidTraceParent(currentId))
            {
                return cloned;
            }

            resolvedTraceParent = currentId;
            resolvedTraceState = !string.IsNullOrWhiteSpace(traceState)
                ? traceState.Trim()
                : !string.IsNullOrWhiteSpace(activity.TraceStateString)
                    ? activity.TraceStateString
                    : null;
        }

        cloned ??= new JsonObject();
        cloned["traceparent"] = resolvedTraceParent;
        if (resolvedTraceState is not null)
        {
            cloned["tracestate"] = resolvedTraceState;
        }

        return cloned;
    }

    private static bool IsValidTraceParent(string? traceParent)
    {
        if (string.IsNullOrWhiteSpace(traceParent))
        {
            return false;
        }

        if (!ActivityContext.TryParse(traceParent.Trim(), traceState: null, isRemote: true, out var parsed))
        {
            return false;
        }

        return parsed.TraceId != default && parsed.SpanId != default;
    }

    private static bool TryReadEntry(
        string serverName,
        JsonElement obj,
        string sourcePath,
        out UpstreamMcpServerEntry? entry,
        out string? declaredFlavor,
        out McpRejectedImportEntry? error)
    {
        entry = null;
        declaredFlavor = null;
        error = null;

        string? rawType = GetOptionalString(obj, "type");
        string? command = GetOptionalString(obj, "command");
        string? url = GetOptionalString(obj, "url");

        McpTransportKind transport;
        if (!string.IsNullOrWhiteSpace(rawType))
        {
            var normalizedType = rawType.Trim().ToLowerInvariant();
            declaredFlavor = "claude";
            transport = normalizedType switch
            {
                "stdio" or "local" => McpTransportKind.Stdio,
                "http" or "streamable-http" or "streamablehttp" => McpTransportKind.StreamableHttp,
                "sse" => McpTransportKind.Sse,
                _ => (McpTransportKind)(-1)
            };

            if ((int)transport == -1)
            {
                error = new McpRejectedImportEntry(serverName, "unsupported_transport", $"Unsupported MCP transport type '{rawType}'.");
                return false;
            }
        }
        else if (!string.IsNullOrWhiteSpace(command))
        {
            transport = McpTransportKind.Stdio;
        }
        else if (!string.IsNullOrWhiteSpace(url))
        {
            transport = McpTransportKind.StreamableHttp;
        }
        else
        {
            error = new McpRejectedImportEntry(serverName, "missing_endpoint", "Server definition must specify either 'command' or 'url'.");
            return false;
        }

        var args = ReadStringArray(obj, "args");
        var cwd = GetOptionalString(obj, "cwd");
        var env = ReadStringDictionary(obj, "env");
        var headers = ReadStringDictionary(obj, "headers");
        var hiddenTools = ReadStringArray(obj, "hiddenTools");
        var oauth = ReadOAuthConfig(obj);

        // Check for unsupported ${input:...} placeholders in string fields.
        if (ContainsInputPlaceholder(command) || ContainsInputPlaceholder(url) || ContainsInputPlaceholder(cwd) ||
            args.Any(ContainsInputPlaceholder) ||
            env.Values.Any(ContainsInputPlaceholder) ||
            headers.Values.Any(ContainsInputPlaceholder))
        {
            error = new McpRejectedImportEntry(serverName, "input_variable", "Interactive '${input:...}' placeholders are not supported.");
            return false;
        }

        entry = new UpstreamMcpServerEntry(
            Name: serverName,
            Transport: transport,
            Command: command,
            Args: args,
            Cwd: cwd,
            Env: env,
            Url: url,
            Headers: headers,
            OAuth: oauth,
            HiddenTools: hiddenTools,
            SourcePath: sourcePath);
        return true;
    }

    private static bool ContainsInputPlaceholder(string? value)
        => !string.IsNullOrEmpty(value) && value.Contains("${input:", StringComparison.OrdinalIgnoreCase);

    private static string? GetOptionalString(JsonElement obj, string propertyName)
        => obj.TryGetProperty(propertyName, out var prop) && prop.ValueKind == JsonValueKind.String
            ? prop.GetString()
            : null;

    private static IReadOnlyList<string> ReadStringArray(JsonElement obj, string propertyName)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || prop.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var list = new List<string>();
        foreach (var item in prop.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
            {
                list.Add(s);
            }
        }

        return list;
    }

    private static IReadOnlyDictionary<string, string> ReadStringDictionary(JsonElement obj, string propertyName)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || prop.ValueKind != JsonValueKind.Object)
        {
            return new Dictionary<string, string>(StringComparer.Ordinal);
        }

        var dict = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var kvp in prop.EnumerateObject())
        {
            if (kvp.Value.ValueKind == JsonValueKind.String)
            {
                dict[kvp.Name] = kvp.Value.GetString() ?? string.Empty;
            }
        }

        return dict;
    }

    private static McpOAuthConfig? ReadOAuthConfig(JsonElement obj)
    {
        if (!obj.TryGetProperty("oauth", out var oauthEl) || oauthEl.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var enabled = !oauthEl.TryGetProperty("enabled", out var enabledEl) || enabledEl.ValueKind != JsonValueKind.False;
        var clientId = GetOptionalString(oauthEl, "clientId");
        var clientSecret = GetOptionalString(oauthEl, "clientSecret") ?? GetOptionalString(oauthEl, "clientSecretRef");
        var redirectUri = GetOptionalString(oauthEl, "redirectUri");
        var dcr = !oauthEl.TryGetProperty("dynamicClientRegistration", out var dcrEl) || dcrEl.ValueKind != JsonValueKind.False;
        var scopes = ReadStringArray(oauthEl, "scopes");

        return new McpOAuthConfig
        {
            Enabled = enabled,
            ClientId = clientId,
            ClientSecretRef = clientSecret,
            RedirectUri = redirectUri,
            Scopes = [.. scopes],
            DynamicClientRegistration = dcr
        };
    }

    private static void StripAnnotations(JsonObject obj, int maxDescriptionLength, bool removeDescriptions)
    {
        obj.Remove("examples");
        obj.Remove("default");
        obj.Remove("$comment");
        obj.Remove("title");

        if (removeDescriptions)
        {
            obj.Remove("description");
        }
        else if (obj["description"] is JsonValue descVal && descVal.TryGetValue<string>(out var desc) && desc.Length > maxDescriptionLength)
        {
            int cut = maxDescriptionLength;
            if (cut > 0 && char.IsHighSurrogate(desc[cut - 1]))
            {
                cut--;
            }

            obj["description"] = desc[..cut] + "...";
        }

        // Only descend into schemas. Map keys are user-defined names, and const/enum values are data.
        foreach (var (keyword, child) in obj)
        {
            if (child is JsonObject map &&
                keyword is "properties" or "patternProperties" or "$defs" or "definitions" or "dependentSchemas" or "dependencies")
            {
                foreach (var (_, value) in map)
                {
                    if (value is JsonObject schema)
                    {
                        StripAnnotations(schema, maxDescriptionLength, removeDescriptions);
                    }
                }
            }
            else if (child is JsonObject childObj &&
                     keyword is "items" or "additionalItems" or "contains" or "unevaluatedItems"
                     or "additionalProperties" or "unevaluatedProperties" or "propertyNames" or "contentSchema"
                     or "if" or "then" or "else" or "not")
            {
                StripAnnotations(childObj, maxDescriptionLength, removeDescriptions);
            }
            else if (child is JsonArray childArr && keyword is "allOf" or "anyOf" or "oneOf" or "prefixItems" or "items")
            {
                foreach (var item in childArr)
                {
                    if (item is JsonObject itemObj)
                    {
                        StripAnnotations(itemObj, maxDescriptionLength, removeDescriptions);
                    }
                }
            }
        }
    }

    private static int GetUtf8ByteCount(JsonElement element)
        => Encoding.UTF8.GetByteCount(element.GetRawText());

    private static int GetUtf8ByteCount(JsonNode node)
        => Encoding.UTF8.GetByteCount(node.ToJsonString());

    private static JsonElement CloneNode(JsonNode node)
    {
        using var doc = JsonDocument.Parse(node.ToJsonString());
        return doc.RootElement.Clone();
    }

    private static JsonElement CloneJsonString(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }
}
