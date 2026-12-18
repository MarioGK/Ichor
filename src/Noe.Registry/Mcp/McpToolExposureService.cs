using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Registry.Mcp;

/// <summary>
/// Descriptor of an MCP tool registered with <see cref="McpToolExposureService"/>.
/// </summary>
public sealed record McpToolDefinition(
    string ServerKey,
    string ToolName,
    string? Title,
    string? Description,
    JsonElement InputSchema,
    bool Enabled = true,
    bool ReadOnly = false);

/// <summary>
/// Proxy tool descriptor returned by <c>tool_search</c> with a collision-safe <c>{server}__{tool}</c> alias
/// and an input schema guaranteed to fit within the configured UTF-8 byte budget (default 8 KiB).
/// </summary>
public sealed record McpExposedTool(
    string Alias,
    string ServerKey,
    string ToolName,
    string? Title,
    string? Description,
    JsonElement InputSchema,
    int SchemaByteLength,
    bool WasCompacted,
    bool ReadOnly);

/// <summary>
/// Result of invoking a routed MCP tool call via <see cref="McpToolExposureService.CallAsync"/>.
/// </summary>
public sealed record McpToolCallResult(
    string Alias,
    string ServerKey,
    string ToolName,
    JsonObject? ForwardedMeta,
    JsonNode? Payload,
    bool IsError = false);

/// <summary>
/// Callback delegate forwarding a resolved <c>(serverKey, toolName)</c> invocation with trace-propagated <c>_meta</c>.
/// </summary>
public delegate ValueTask<JsonNode?> McpToolInvoker(
    string serverKey,
    string toolName,
    JsonObject? arguments,
    JsonObject? meta,
    CancellationToken ct);

/// <summary>
/// <c>t3code</c>-parity lazy MCP tool exposure layer implementing <c>tool_search(query, limit)</c> and
/// <c>tool_call</c> routing with collision-safe <c>{server}__{tool}</c> aliasing, hidden-tool filtering
/// (<c>DottedOrSet</c>), &lt;= 8 KiB proxy JSON schema budgeting, and W3C <c>traceparent</c>/<c>tracestate</c>
/// propagation via <c>_meta</c>.
/// </summary>
public sealed class McpToolExposureService
{
    public const int DefaultMaxProxySchemaBytes = 8 * 1024;
    public const int DefaultMaxToolSearchResponseBytes = 8 * 1024;
    public const int DefaultSearchLimit = 20;

    private readonly IMcpUpstreamAdapter _adapter;
    private readonly int _maxProxySchemaBytes;
    private readonly McpToolInvoker? _invoker;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, IReadOnlyList<McpToolDefinition>> _serverTools = new(StringComparer.Ordinal);
    private readonly Dictionary<string, HashSet<string>> _serverHiddenTools = new(StringComparer.Ordinal);
    private readonly HashSet<string> _globalHiddenTools = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, RegisteredToolEntry> _aliasIndex = new(StringComparer.Ordinal);
    private Dictionary<(string Server, string Tool), string> _reverseIndex = new();
    private IReadOnlyList<RegisteredToolEntry> _orderedEntries = [];

    private sealed record RegisteredToolEntry(
        McpToolDefinition Definition,
        string Alias,
        JsonElement CompactedSchema,
        int SchemaByteLength,
        bool WasCompacted,
        bool IsHidden);

    public McpToolExposureService(
        McpToolInvoker? invoker = null,
        IMcpUpstreamAdapter? adapter = null,
        int maxProxySchemaBytes = DefaultMaxProxySchemaBytes,
        int maxToolSearchResponseBytes = DefaultMaxToolSearchResponseBytes)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxProxySchemaBytes, 2);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxToolSearchResponseBytes, 2);

        _invoker = invoker;
        _adapter = adapter ?? StandaloneMcpUpstreamAdapter.Default;
        _maxProxySchemaBytes = maxProxySchemaBytes;
        MaxToolSearchResponseBytes = maxToolSearchResponseBytes;
    }

    public int MaxProxySchemaBytes => _maxProxySchemaBytes;

    /// <summary>Maximum UTF-8 size of the complete JSON array returned by tool_search.</summary>
    public int MaxToolSearchResponseBytes { get; }

    /// <summary>
    /// Replaces the tool catalog and optional hidden-tool filter for <paramref name="serverKey"/>.
    /// Recomputes deterministic collision-safe aliases across all registered servers.
    /// </summary>
    public void SetServerTools(
        string serverKey,
        IEnumerable<McpToolDefinition> tools,
        IEnumerable<string>? hiddenTools = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serverKey);
        ArgumentNullException.ThrowIfNull(tools);

        var toolList = tools
            .Where(t => t.ServerKey.Equals(serverKey, StringComparison.Ordinal))
            .Select(static t => t.InputSchema.ValueKind == JsonValueKind.Undefined
                ? t : t with { InputSchema = t.InputSchema.Clone() })
            .OrderBy(static t => t.ToolName, StringComparer.Ordinal)
            .ToArray();

        lock (_gate)
        {
            _serverTools[serverKey] = toolList;
            if (hiddenTools is not null)
            {
                _serverHiddenTools[serverKey] = new HashSet<string>(hiddenTools, StringComparer.OrdinalIgnoreCase);
            }
            else
            {
                _serverHiddenTools.Remove(serverKey);
            }

            RebuildIndexLocked();
        }
    }

    /// <summary>
    /// Removes all tools registered under <paramref name="serverKey"/>.
    /// </summary>
    public void RemoveServer(string serverKey)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serverKey);
        lock (_gate)
        {
            _serverTools.Remove(serverKey);
            _serverHiddenTools.Remove(serverKey);
            RebuildIndexLocked();
        }
    }

    /// <summary>
    /// Replaces the global hidden-tool set (supports exact name, <c>server.tool</c>, <c>server__tool</c>, <c>server.*</c>, or <c>*</c>).
    /// </summary>
    public void SetHiddenTools(IEnumerable<string> hiddenTools)
    {
        ArgumentNullException.ThrowIfNull(hiddenTools);
        lock (_gate)
        {
            _globalHiddenTools.Clear();
            foreach (var entry in hiddenTools)
            {
                if (!string.IsNullOrWhiteSpace(entry))
                {
                    _globalHiddenTools.Add(entry.Trim());
                }
            }

            RebuildIndexLocked();
        }
    }

    /// <summary>
    /// Implements lazy <c>tool_search(query, limit)</c> over registered MCP tools.
    /// Returns the ranked prefix fitting both the count limit and <see cref="MaxToolSearchResponseBytes"/>.
    /// The first match may be further compacted to leave space for descriptor metadata.
    /// </summary>
    public IReadOnlyList<McpExposedTool> Search(
        string? query = null,
        int limit = DefaultSearchLimit,
        IReadOnlySet<string>? additionalHiddenTools = null)
    {
        if (limit <= 0)
        {
            return [];
        }

        IReadOnlyList<RegisteredToolEntry> snapshot;
        lock (_gate)
        {
            snapshot = _orderedEntries;
        }

        var tokens = TokenizeQuery(query);
        var scored = new List<(RegisteredToolEntry Entry, int Score)>();

        foreach (var entry in snapshot)
        {
            if (!entry.Definition.Enabled || entry.IsHidden)
            {
                continue;
            }

            if (additionalHiddenTools is not null &&
                IsHiddenBySet(entry.Definition.ServerKey, entry.Definition.ToolName, entry.Alias, additionalHiddenTools))
            {
                continue;
            }

            int score = ScoreMatch(entry, tokens);
            if (tokens.Length > 0 && score <= 0)
            {
                continue;
            }

            scored.Add((entry, score));
        }

        List<McpExposedTool> results = [];
        int remaining = MaxToolSearchResponseBytes - 2; // Array brackets.
        foreach (var (entry, _) in scored.OrderByDescending(static x => x.Score)
                     .ThenBy(static x => x.Entry.Alias, StringComparer.Ordinal).Take(limit))
        {
            var tool = ToExposedTool(entry);
            int bytes = DescriptorBytes(tool);
            if (results.Count == 0 && bytes > remaining)
            {
                (tool, bytes) = CompactFirstMatch(tool, remaining);
            }

            int separator = results.Count == 0 ? 0 : 1;
            if (bytes > remaining - separator)
            {
                break;
            }

            results.Add(tool);
            remaining -= bytes + separator;
        }

        return results;
    }

    private static int DescriptorBytes(McpExposedTool tool) =>
        JsonSerializer.SerializeToUtf8Bytes(tool, NoeJsonConventions.Options).Length;

    private (McpExposedTool Tool, int Bytes) CompactFirstMatch(McpExposedTool tool, int budget)
    {
        // Reserve the envelope (including the original byte-count digits) before compacting the schema.
        var envelope = tool with { InputSchema = JsonElement.Parse("{}"), WasCompacted = true };
        int envelopeBytes = DescriptorBytes(envelope);
        if (envelopeBytes > budget)
        {
            envelope = envelope with { Title = null, Description = null };
            envelopeBytes = DescriptorBytes(envelope);
        }

        int schemaBudget = Math.Min(MaxProxySchemaBytes, budget - envelopeBytes + 2);
        if (schemaBudget >= 2)
        {
            // Normalize literal Unicode to the wire encoding before sizing the reduced schema.
            var encoded = JsonSerializer.SerializeToElement(tool.InputSchema, NoeJsonConventions.Options);
            var schema = _adapter.CompactSchemaToBudget(encoded, schemaBudget);
            var compact = envelope with { InputSchema = schema, SchemaByteLength = GetSchemaByteLength(schema) };
            int bytes = DescriptorBytes(compact);
            if (bytes <= budget)
            {
                return (compact, bytes);
            }
        }

        var minimal = envelope with { SchemaByteLength = 2 };
        return (minimal, DescriptorBytes(minimal));
    }

    /// <summary>
    /// Looks up a registered tool by collision-safe alias or dotted <c>server.tool</c> reference.
    /// </summary>
    public McpExposedTool? Resolve(string aliasOrReference, IReadOnlySet<string>? additionalHiddenTools = null)
    {
        if (string.IsNullOrWhiteSpace(aliasOrReference))
        {
            return null;
        }

        RegisteredToolEntry? entry;
        lock (_gate)
        {
            entry = FindEntryLocked(aliasOrReference);
        }

        if (entry is null || !entry.Definition.Enabled || entry.IsHidden)
        {
            return null;
        }

        if (additionalHiddenTools is not null &&
            IsHiddenBySet(entry.Definition.ServerKey, entry.Definition.ToolName, entry.Alias, additionalHiddenTools))
        {
            return null;
        }

        return ToExposedTool(entry);
    }

    /// <summary>
    /// Routes a <c>tool_call</c> to the resolved MCP server/tool with W3C <c>traceparent</c>/<c>tracestate</c>
    /// injected into <c>_meta</c> when <see cref="System.Diagnostics.Activity.Current"/> or explicit trace context is available.
    /// </summary>
    public async ValueTask<NoeResult<McpToolCallResult>> CallAsync(
        string aliasOrReference,
        JsonObject? arguments = null,
        JsonObject? meta = null,
        string? traceParent = null,
        string? traceState = null,
        bool overwriteTraceContext = false,
        IReadOnlySet<string>? additionalHiddenTools = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(aliasOrReference);
        ct.ThrowIfCancellationRequested();

        RegisteredToolEntry? entry;
        lock (_gate)
        {
            entry = FindEntryLocked(aliasOrReference);
        }

        if (entry is null)
        {
            return NoeResult<McpToolCallResult>.Failure(
                NoeErrorCode.NotFound,
                $"MCP tool '{aliasOrReference}' is not registered.");
        }

        if (!entry.Definition.Enabled)
        {
            return NoeResult<McpToolCallResult>.Failure(
                NoeErrorCode.PolicyDenied,
                $"MCP tool '{entry.Alias}' is disabled.");
        }

        if (entry.IsHidden ||
            (additionalHiddenTools is not null &&
             IsHiddenBySet(entry.Definition.ServerKey, entry.Definition.ToolName, entry.Alias, additionalHiddenTools)))
        {
            return NoeResult<McpToolCallResult>.Failure(
                NoeErrorCode.PolicyDenied,
                $"MCP tool '{entry.Alias}' is hidden by policy.");
        }

        if (_invoker is null)
        {
            return NoeResult<McpToolCallResult>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "No MCP tool invoker is configured for this exposure service.");
        }

        var forwardedMeta = _adapter.AttachTraceContext(meta, traceParent, traceState, overwriteTraceContext);
        var clonedArgs = arguments is null ? null : (JsonObject)arguments.DeepClone();
        var payload = await _invoker(entry.Definition.ServerKey, entry.Definition.ToolName, clonedArgs, forwardedMeta, ct)
            .ConfigureAwait(false);

        return NoeResult<McpToolCallResult>.Success(new McpToolCallResult(
            Alias: entry.Alias,
            ServerKey: entry.Definition.ServerKey,
            ToolName: entry.Definition.ToolName,
            ForwardedMeta: forwardedMeta,
            Payload: payload));
    }

    private RegisteredToolEntry? FindEntryLocked(string aliasOrReference)
    {
        var key = aliasOrReference.Trim();
        if (_aliasIndex.TryGetValue(key, out var byAlias))
        {
            return byAlias;
        }

        int dot = key.IndexOf('.');
        if (dot > 0 && dot < key.Length - 1)
        {
            var server = key[..dot];
            var tool = key[(dot + 1)..];
            if (_reverseIndex.TryGetValue((server, tool), out var alias) && _aliasIndex.TryGetValue(alias, out var byDotted))
            {
                return byDotted;
            }
        }

        return null;
    }

    private void RebuildIndexLocked()
    {
        var allTools = new List<McpToolDefinition>();
        foreach (var (_, tools) in _serverTools.OrderBy(static kvp => kvp.Key, StringComparer.Ordinal))
        {
            allTools.AddRange(tools);
        }

        // Group by candidate sanitized alias "{server}__{tool}" so collisions are deterministically disambiguated.
        var byCandidate = new Dictionary<string, List<McpToolDefinition>>(StringComparer.Ordinal);
        foreach (var tool in allTools)
        {
            var serverPart = _adapter.SanitizeAliasPart(tool.ServerKey);
            var toolPart = _adapter.SanitizeAliasPart(tool.ToolName);
            var candidate = $"{serverPart}__{toolPart}";
            if (!byCandidate.TryGetValue(candidate, out var list))
            {
                list = [];
                byCandidate[candidate] = list;
            }

            list.Add(tool);
        }

        var aliasIndex = new Dictionary<string, RegisteredToolEntry>(allTools.Count, StringComparer.Ordinal);
        var reverseIndex = new Dictionary<(string Server, string Tool), string>(allTools.Count);
        var ordered = new List<RegisteredToolEntry>(allTools.Count);

        foreach (var (candidate, group) in byCandidate.OrderBy(static kvp => kvp.Key, StringComparer.Ordinal))
        {
            bool hasCollision = group.Count > 1;
            foreach (var tool in group.OrderBy(static t => t.ServerKey, StringComparer.Ordinal).ThenBy(static t => t.ToolName, StringComparer.Ordinal))
            {
                var alias = hasCollision
                    ? $"{candidate}__{ComputeShortHash(tool.ServerKey, tool.ToolName)}"
                    : candidate;

                // Extremely unlikely fallback if a hash suffix also collided.
                int suffix = 2;
                var uniqueAlias = alias;
                while (aliasIndex.ContainsKey(uniqueAlias))
                {
                    uniqueAlias = $"{alias}_{suffix++}";
                }

                var originalBytes = GetSchemaByteLength(tool.InputSchema);
                var compacted = _adapter.CompactSchemaToBudget(tool.InputSchema, _maxProxySchemaBytes).Clone();
                var compactedBytes = GetSchemaByteLength(compacted);
                bool wasCompacted = compactedBytes != originalBytes;

                bool isHidden = IsHiddenBySet(tool.ServerKey, tool.ToolName, uniqueAlias, _globalHiddenTools);
                if (!isHidden && _serverHiddenTools.TryGetValue(tool.ServerKey, out var perServerHidden))
                {
                    isHidden = IsHiddenBySet(tool.ServerKey, tool.ToolName, uniqueAlias, perServerHidden);
                }

                var entry = new RegisteredToolEntry(
                    Definition: tool,
                    Alias: uniqueAlias,
                    CompactedSchema: compacted,
                    SchemaByteLength: compactedBytes,
                    WasCompacted: originalBytes > _maxProxySchemaBytes || wasCompacted,
                    IsHidden: isHidden);

                aliasIndex[uniqueAlias] = entry;
                reverseIndex[(tool.ServerKey, tool.ToolName)] = uniqueAlias;
                ordered.Add(entry);
            }
        }

        _aliasIndex = aliasIndex;
        _reverseIndex = reverseIndex;
        _orderedEntries = ordered;
    }

    private static bool IsHiddenBySet(string serverKey, string toolName, string alias, IReadOnlySet<string> hiddenSet)
    {
        if (hiddenSet.Count == 0)
        {
            return false;
        }

        return hiddenSet.Contains("*")
               || hiddenSet.Contains(toolName)
               || hiddenSet.Contains(alias)
               || hiddenSet.Contains($"{serverKey}.{toolName}")
               || hiddenSet.Contains($"{serverKey}__{toolName}")
               || hiddenSet.Contains($"{serverKey}.*");
    }

    private static string[] TokenizeQuery(string? query)
    {
        if (string.IsNullOrWhiteSpace(query))
        {
            return [];
        }

        return query
            .Split([' ', '\t', '\r', '\n', ',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(static t => t.ToLowerInvariant())
            .Distinct(StringComparer.Ordinal)
            .ToArray();
    }

    private static int ScoreMatch(RegisteredToolEntry entry, string[] tokens)
    {
        if (tokens.Length == 0)
        {
            return 1;
        }

        var alias = entry.Alias.ToLowerInvariant();
        var server = entry.Definition.ServerKey.ToLowerInvariant();
        var tool = entry.Definition.ToolName.ToLowerInvariant();
        var title = entry.Definition.Title?.ToLowerInvariant() ?? string.Empty;
        var description = entry.Definition.Description?.ToLowerInvariant() ?? string.Empty;

        int score = 0;
        foreach (var token in tokens)
        {
            int tokenScore = 0;
            if (tool.Equals(token, StringComparison.Ordinal) || alias.Equals(token, StringComparison.Ordinal))
            {
                tokenScore = 100;
            }
            else if (tool.Contains(token, StringComparison.Ordinal))
            {
                tokenScore = 40;
            }
            else if (alias.Contains(token, StringComparison.Ordinal))
            {
                tokenScore = 30;
            }
            else if (server.Contains(token, StringComparison.Ordinal))
            {
                tokenScore = 20;
            }
            else if (title.Contains(token, StringComparison.Ordinal))
            {
                tokenScore = 15;
            }
            else if (description.Contains(token, StringComparison.Ordinal))
            {
                tokenScore = 10;
            }

            if (tokenScore == 0)
            {
                return 0;
            }

            score += tokenScore;
        }

        return score;
    }

    private static string ComputeShortHash(string serverKey, string toolName)
    {
        var input = Encoding.UTF8.GetBytes($"{serverKey}\0{toolName}");
        var hash = SHA256.HashData(input);
        return Convert.ToHexStringLower(hash.AsSpan(0, 4));
    }

    private static int GetSchemaByteLength(JsonElement schema)
        => schema.ValueKind is JsonValueKind.Undefined ? 0 : Encoding.UTF8.GetByteCount(schema.GetRawText());

    private static McpExposedTool ToExposedTool(RegisteredToolEntry entry)
        => new(
            Alias: entry.Alias,
            ServerKey: entry.Definition.ServerKey,
            ToolName: entry.Definition.ToolName,
            Title: entry.Definition.Title,
            Description: entry.Definition.Description,
            InputSchema: entry.CompactedSchema.Clone(),
            SchemaByteLength: entry.SchemaByteLength,
            WasCompacted: entry.WasCompacted,
            ReadOnly: entry.Definition.ReadOnly);
}
