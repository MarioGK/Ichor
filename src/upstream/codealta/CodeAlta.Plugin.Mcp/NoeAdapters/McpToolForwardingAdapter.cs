// NOE: C08e public MCP tool-forwarding, reference/alias, schema budget, MCP Apps, and instructions adapter.
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ModelContextProtocol;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Public descriptor of an MCP tool for aliasing, query filtering, and proxy schema budgeting.
/// </summary>
public sealed record NoeMcpToolDescriptor
{
    /// <summary>Gets the logical MCP server key.</summary>
    public required string Server { get; init; }

    /// <summary>Gets the tool name as declared by the MCP server.</summary>
    public required string Name { get; init; }

    /// <summary>Gets the deterministic model-facing tool alias (<c>mcp__&lt;server&gt;__&lt;tool&gt;</c>).</summary>
    public required string Alias { get; init; }

    /// <summary>Gets the optional human-readable tool title.</summary>
    public string? Title { get; init; }

    /// <summary>Gets the optional tool description.</summary>
    public string? Description { get; init; }

    /// <summary>Gets the JSON Schema describing tool input arguments.</summary>
    public required JsonElement InputSchema { get; init; }

    /// <summary>Gets the optional JSON Schema describing structured tool output.</summary>
    public JsonElement? OutputSchema { get; init; }

    /// <summary>Gets whether the tool declares a read-only annotation hint.</summary>
    public bool ReadOnly { get; init; }

    /// <summary>Gets whether policy allows invoking the tool.</summary>
    public bool Enabled { get; init; } = true;

    /// <summary>Gets the policy disable reason when <see cref="Enabled"/> is <see langword="false"/>.</summary>
    public string? DisabledReason { get; init; }

    /// <summary>Gets the optional <c>ui://</c> MCP Apps resource URI declared by the tool.</summary>
    public string? UiResourceUri { get; init; }

    /// <summary>Gets the optional MCP Apps visibility list (<c>model</c>, <c>app</c>, or both).</summary>
    public IReadOnlyList<string>? Visibility { get; init; }

    /// <summary>Gets the optional server version string pinned for the tool.</summary>
    public string? ServerVersion { get; init; }

    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpToolDescriptor {{ Server = {Server}, Name = {Name}, Alias = {Alias}, Enabled = {Enabled}, ReadOnly = {ReadOnly}, UiResourceUri = {UiResourceUri ?? "<null>"} }}";
}

/// <summary>
/// Parsed MCP Apps metadata from a tool's <c>_meta</c> object.
/// </summary>
/// <param name="UiResourceUri">The validated <c>ui://</c> resource URI, or <see langword="null"/>.</param>
/// <param name="Visibility">The declared audience list, or <see langword="null"/> when unrestricted.</param>
/// <param name="IsVisibleToModel">Whether the tool may be offered to the model.</param>
/// <param name="IsVisibleToApp">Whether the tool may be called by an MCP Apps view.</param>
public sealed record NoeMcpToolAppMeta(
    string? UiResourceUri,
    IReadOnlyList<string>? Visibility,
    bool IsVisibleToModel,
    bool IsVisibleToApp);

/// <summary>
/// Options controlling a forwarded MCP tool call via <see cref="McpToolForwardingAdapter.ForwardToolCallAsync"/>.
/// </summary>
public sealed record NoeMcpToolForwardOptions
{
    /// <summary>Gets the logical MCP server key used in results and diagnostics.</summary>
    public string? ServerKey { get; init; }

    /// <summary>Gets the model-facing alias used in the converted tool call result.</summary>
    public string? ToolAlias { get; init; }

    /// <summary>Gets optional caller-supplied MCP <c>_meta</c> entries to forward alongside trace context.</summary>
    public JsonObject? Meta { get; init; }

    /// <summary>Gets an explicit W3C <c>traceparent</c>, or <see langword="null"/> to propagate <see cref="System.Diagnostics.Activity.Current"/>.</summary>
    public string? TraceParent { get; init; }

    /// <summary>Gets an explicit W3C <c>tracestate</c>, or <see langword="null"/> to propagate <see cref="System.Diagnostics.Activity.Current"/>.</summary>
    public string? TraceState { get; init; }

    /// <summary>Gets whether explicit/current trace context overwrites an existing valid <c>traceparent</c> in <see cref="Meta"/>.</summary>
    public bool OverwriteTraceContext { get; init; }

    /// <summary>Gets an optional MCP progress token.</summary>
    public ProgressToken? ProgressToken { get; init; }

    /// <summary>Gets an optional call timeout; when <see langword="null"/>, only the caller's cancellation token applies.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Gets the maximum output character budget applied to text and structured content (defaults to 120,000).</summary>
    public int MaxOutputChars { get; init; } = McpToolForwardingAdapter.DefaultMaxToolOutputChars;

    /// <summary>Gets the tool's optional <c>ui://</c> MCP Apps resource URI so view payloads are preserved within budget.</summary>
    public string? UiResourceUri { get; init; }

    /// <summary>Gets an optional secret-restoring redactor applied to exception messages before returning diagnostics.</summary>
    public Func<string, string>? DiagnosticRedactor { get; init; }
}

/// <summary>
/// A single converted content block returned by a forwarded MCP tool call.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> omits raw <see cref="Text"/> and <see cref="ImageBase64"/> payloads.
/// </remarks>
public sealed record NoeMcpContentBlock
{
    /// <summary>Gets the MCP content block type (such as <c>text</c>, <c>image</c>, <c>audio</c>, or <c>resource</c>).</summary>
    public required string Type { get; init; }

    /// <summary>Gets the redacted text content for text blocks, if any.</summary>
    public string? Text { get; init; }

    /// <summary>Gets the MIME type for media or resource blocks, if any.</summary>
    public string? MimeType { get; init; }

    /// <summary>Gets the safe summary label for non-text content blocks, if any.</summary>
    public string? Summary { get; init; }

    /// <summary>Gets the base64-encoded image payload for accepted image blocks, if any.</summary>
    public string? ImageBase64 { get; init; }

    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpContentBlock {{ Type = {Type}, MimeType = {MimeType ?? "<null>"}, TextLength = {Text?.Length ?? 0}, HasImage = {ImageBase64 is not null}, Summary = {Summary ?? "<null>"} }}";
}

/// <summary>
/// Bounded MCP Apps payload preserved for sandboxed iframe views.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> emits only <see cref="ResourceUri"/> and presence flags, never raw payload JSON.
/// </remarks>
public sealed record NoeMcpAppResult(
    string ResourceUri,
    JsonElement? StructuredContent,
    JsonElement? Meta,
    JsonElement? Content = null)
{
    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpAppResult {{ ResourceUri = {ResourceUri}, HasStructuredContent = {StructuredContent is not null}, HasMeta = {Meta is not null}, HasContent = {Content is not null} }}";
}

/// <summary>
/// Converted, secret-redacted result of an MCP tool call.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> emits only call metadata and never raw content text or structured JSON.
/// </remarks>
public sealed record NoeMcpToolCallResult
{
    /// <summary>Gets the logical MCP server key.</summary>
    public required string Server { get; init; }

    /// <summary>Gets the MCP tool name.</summary>
    public required string Name { get; init; }

    /// <summary>Gets the model-facing tool alias.</summary>
    public required string Alias { get; init; }

    /// <summary>Gets whether the MCP server reported the call as an error.</summary>
    public bool IsError { get; init; }

    /// <summary>Gets the converted content blocks.</summary>
    public IReadOnlyList<NoeMcpContentBlock> Content { get; init; } = [];

    /// <summary>Gets the concatenated redacted text content, or <see langword="null"/> when none.</summary>
    public string? ContentText { get; init; }

    /// <summary>Gets the redacted structured JSON content when within budget, or <see langword="null"/>.</summary>
    public JsonElement? StructuredContent { get; init; }

    /// <summary>Gets whether text or structured content was truncated to fit the output character limit.</summary>
    public bool Truncated { get; init; }

    /// <summary>Gets the bounded MCP Apps view payload when the tool declares a <c>ui://</c> view, or <see langword="null"/>.</summary>
    public NoeMcpAppResult? App { get; init; }

    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpToolCallResult {{ Server = {Server}, Name = {Name}, Alias = {Alias}, IsError = {IsError}, BlockCount = {Content.Count}, ContentTextLength = {ContentText?.Length ?? 0}, HasStructuredContent = {StructuredContent is not null}, Truncated = {Truncated}, HasApp = {App is not null} }}";
}

/// <summary>
/// Outcome of a forwarded MCP tool call containing either the converted result or a secret-safe diagnostic.
/// </summary>
public sealed record NoeMcpToolForwardOutcome
{
    /// <summary>Gets a value indicating whether the tool call completed at the transport level.</summary>
    public bool Succeeded => Result is not null && Diagnostic is null;

    /// <summary>Gets the converted tool call result when <see cref="Succeeded"/> is <see langword="true"/>.</summary>
    public NoeMcpToolCallResult? Result { get; init; }

    /// <summary>Gets the secret-safe diagnostic when the call timed out or failed at the transport level.</summary>
    public NoeMcpDiagnostic? Diagnostic { get; init; }
}

/// <summary>
/// Public facade over CodeAlta's internal MCP tool reference (<c>McpToolReference</c>), aliasing and query filtering
/// (<c>McpRuntimeService</c>), proxy schema budgeting, MCP Apps metadata (<c>McpApps</c>), server instructions
/// (<c>McpServerInstructions</c>), and trace-propagating tool-call forwarding helpers.
/// </summary>
public static class McpToolForwardingAdapter
{
    /// <summary>Prefix used by MCP tool and server references (<c>mcp:</c>).</summary>
    public const string ToolReferencePrefix = McpToolReference.Prefix;

    /// <summary>Default UTF-8 byte cap for deferred <c>tool_search</c>/<c>tool_call</c> proxy schemas (8 KiB).</summary>
    public const int DefaultMaxProxySchemaBytes = 8 * 1024;

    /// <summary>Default maximum output character budget for converted tool call results.</summary>
    public const int DefaultMaxToolOutputChars = 120_000;

    /// <summary>MCP Apps capability extension identifier (<c>io.modelcontextprotocol/ui</c>).</summary>
    public const string AppsExtensionId = McpApps.ExtensionId;

    /// <summary>MIME type for MCP Apps HTML views (<c>text/html;profile=mcp-app</c>).</summary>
    public const string AppsHtmlMimeType = McpApps.HtmlMimeType;

    /// <summary>Resource URI scheme for MCP Apps views (<c>ui://</c>).</summary>
    public const string AppsResourceScheme = McpApps.ResourceScheme;

    /// <summary>MCP Apps audience value allowing model invocation (<c>model</c>).</summary>
    public const string AppsModelVisibility = McpApps.ModelVisibility;

    /// <summary>MCP Apps audience value allowing view invocation (<c>app</c>).</summary>
    public const string AppsAppVisibility = McpApps.AppVisibility;

    /// <summary>Maximum retained character length for a single server's instructions.</summary>
    public const int InstructionsMaximumChars = McpServerInstructions.MaximumChars;

    /// <summary>Maximum combined character length for server instructions in a prompt.</summary>
    public const int InstructionsMaximumPromptChars = McpServerInstructions.MaximumPromptChars;

    /// <summary>Maximum combined UTF-8 byte budget for server instructions in a command record.</summary>
    public const int InstructionsMaximumRecordBytes = McpServerInstructions.MaximumRecordBytes;

    /// <summary>Provenance disclaimer prepended to formatted MCP server instructions.</summary>
    public const string InstructionsProvenance = McpServerInstructions.Provenance;

    private const string MinimalFallbackSchemaJson = "{\"type\":\"object\",\"additionalProperties\":true}";

    /// <summary>Formats a server-wide MCP reference (<c>mcp:&lt;server&gt;</c>).</summary>
    /// <param name="server">The server key.</param>
    /// <returns>The formatted server reference.</returns>
    public static string FormatServerReference(string server)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(server);
        return McpToolReference.OfServer(server);
    }

    /// <summary>Formats a single-tool MCP reference (<c>mcp:&lt;server&gt;/&lt;tool&gt;</c>).</summary>
    /// <param name="server">The server key.</param>
    /// <param name="tool">The tool name.</param>
    /// <returns>The formatted tool reference.</returns>
    public static string FormatToolReference(string server, string tool)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(server);
        ArgumentException.ThrowIfNullOrWhiteSpace(tool);
        return McpToolReference.OfTool(server, tool);
    }

    /// <summary>Parses an MCP reference (<c>mcp:&lt;server&gt;</c> or <c>mcp:&lt;server&gt;/&lt;tool&gt;</c>).</summary>
    /// <param name="reference">The candidate reference string.</param>
    /// <param name="server">The parsed server key on success.</param>
    /// <param name="tool">The parsed tool name when the reference targets a single tool; otherwise <see langword="null"/>.</param>
    /// <returns><see langword="true"/> if parsed as an MCP reference; otherwise <see langword="false"/>.</returns>
    public static bool TryParseToolReference(string? reference, out string server, out string? tool)
        => McpToolReference.TryParse(reference, out server, out tool);

    /// <summary>
    /// Sanitizes an arbitrary server key or tool name into an ASCII identifier fragment suitable for model tool aliases.
    /// </summary>
    /// <param name="value">The raw server key or tool name.</param>
    /// <returns>The sanitized alias fragment.</returns>
    public static string SanitizeAliasPart(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        return McpRuntimeService.SanitizeAliasPart(value);
    }

    /// <summary>
    /// Combines sanitized server and tool alias fragments into the canonical <c>mcp__&lt;server&gt;__&lt;tool&gt;</c> alias.
    /// </summary>
    /// <param name="serverAliasPart">The sanitized (and collision-disambiguated) server alias fragment.</param>
    /// <param name="toolAliasPart">The sanitized (and collision-disambiguated) tool alias fragment.</param>
    /// <returns>The full canonical MCP tool alias.</returns>
    public static string FormatToolAlias(string serverAliasPart, string toolAliasPart)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serverAliasPart);
        ArgumentException.ThrowIfNullOrWhiteSpace(toolAliasPart);
        return McpRuntimeService.CreateAlias(serverAliasPart, toolAliasPart);
    }

    /// <summary>
    /// Computes deterministic, collision-safe alias fragments for a set of raw server keys or tool names,
    /// appending stable <c>_h&lt;8-hex&gt;</c> SHA-256 suffixes when two names sanitize to the same fragment.
    /// </summary>
    /// <param name="rawNames">The raw server keys or tool names.</param>
    /// <returns>A map from each distinct raw name to its collision-safe alias fragment.</returns>
    public static IReadOnlyDictionary<string, string> CreateAliasPartMap(IReadOnlyList<string> rawNames)
    {
        ArgumentNullException.ThrowIfNull(rawNames);
        return McpRuntimeService.CreateAliasPartMap(rawNames);
    }

    /// <summary>
    /// Computes the exact UTF-8 byte length of a serialized JSON schema element.
    /// </summary>
    /// <param name="schema">The JSON schema element.</param>
    /// <returns>The UTF-8 byte count of <paramref name="schema"/>.</returns>
    public static int ComputeSchemaByteLength(JsonElement schema)
        => schema.ValueKind == JsonValueKind.Undefined ? 0 : Encoding.UTF8.GetByteCount(schema.GetRawText());

    /// <summary>
    /// Checks whether a tool's JSON schema fits within the proxy schema UTF-8 byte budget (default 8 KiB).
    /// </summary>
    /// <param name="schema">The JSON schema element.</param>
    /// <param name="maxBytes">The maximum permitted UTF-8 byte length.</param>
    /// <returns><see langword="true"/> if within budget; otherwise <see langword="false"/>.</returns>
    public static bool FitsProxySchemaBudget(JsonElement schema, int maxBytes = DefaultMaxProxySchemaBytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBytes);
        return ComputeSchemaByteLength(schema) <= maxBytes;
    }

    /// <summary>
    /// Returns a cloned JSON schema guaranteed to fit within <paramref name="maxBytes"/> UTF-8 bytes
    /// (default 8 KiB) for deferred <c>tool_search</c>/<c>tool_call</c> proxy exposure.
    /// </summary>
    /// <param name="schema">The original tool input JSON schema.</param>
    /// <param name="wasTruncated">Set to <see langword="true"/> when the schema exceeded the budget and was compacted.</param>
    /// <param name="maxBytes">The maximum permitted UTF-8 byte length (must be at least 64 bytes).</param>
    /// <returns>A cloned <see cref="JsonElement"/> whose UTF-8 representation is at most <paramref name="maxBytes"/> bytes.</returns>
    public static JsonElement CreateBoundedProxySchema(
        JsonElement schema,
        out bool wasTruncated,
        int maxBytes = DefaultMaxProxySchemaBytes)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxBytes, 64);

        if (schema.ValueKind == JsonValueKind.Undefined || schema.ValueKind == JsonValueKind.Null)
        {
            wasTruncated = false;
            return ParseClonedElement(MinimalFallbackSchemaJson);
        }

        if (ComputeSchemaByteLength(schema) <= maxBytes)
        {
            wasTruncated = false;
            return schema.Clone();
        }

        wasTruncated = true;
        if (schema.ValueKind != JsonValueKind.Object)
        {
            return ParseClonedElement(MinimalFallbackSchemaJson);
        }

        // First compaction pass: preserve top-level "type", "required", and compact per-property stubs (type only).
        var compact = new JsonObject
        {
            ["type"] = schema.TryGetProperty("type", out var typeProp) && typeProp.ValueKind == JsonValueKind.String
                ? typeProp.GetString()
                : "object",
            ["additionalProperties"] = true,
        };

        if (schema.TryGetProperty("required", out var requiredProp) && requiredProp.ValueKind == JsonValueKind.Array)
        {
            var requiredArray = new JsonArray();
            foreach (var item in requiredProp.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { } name)
                {
                    requiredArray.Add(name);
                }
            }

            if (requiredArray.Count > 0)
            {
                compact["required"] = requiredArray;
            }
        }

        if (schema.TryGetProperty("properties", out var propsProp) && propsProp.ValueKind == JsonValueKind.Object)
        {
            var compactProps = new JsonObject();
            foreach (var property in propsProp.EnumerateObject())
            {
                var stub = new JsonObject();
                if (property.Value.ValueKind == JsonValueKind.Object &&
                    property.Value.TryGetProperty("type", out var propType) &&
                    propType.ValueKind == JsonValueKind.String &&
                    propType.GetString() is { } propTypeName)
                {
                    stub["type"] = propTypeName;
                }

                compactProps[property.Name] = stub;
            }

            if (compactProps.Count > 0)
            {
                compact["properties"] = compactProps;
            }
        }

        var candidate = compact.ToJsonString();
        if (Encoding.UTF8.GetByteCount(candidate) <= maxBytes)
        {
            return ParseClonedElement(candidate);
        }

        // Second pass: drop properties/required if the property list itself exceeds the byte budget.
        compact.Remove("properties");
        candidate = compact.ToJsonString();
        if (Encoding.UTF8.GetByteCount(candidate) <= maxBytes)
        {
            return ParseClonedElement(candidate);
        }

        return ParseClonedElement(MinimalFallbackSchemaJson);
    }

    /// <summary>
    /// Filters and ranks MCP tools against a natural-language or substring query using CodeAlta's search matcher.
    /// </summary>
    /// <param name="tools">The candidate tool descriptors.</param>
    /// <param name="query">Optional search query.</param>
    /// <returns>The matching tools in ranked order.</returns>
    public static IReadOnlyList<NoeMcpToolDescriptor> FilterToolsByQuery(
        IReadOnlyList<NoeMcpToolDescriptor> tools,
        string? query)
    {
        ArgumentNullException.ThrowIfNull(tools);
        if (string.IsNullOrWhiteSpace(query) || tools.Count == 0)
        {
            return tools;
        }

        var lookup = new Dictionary<McpRuntimeTool, NoeMcpToolDescriptor>(tools.Count);
        var runtimeTools = new McpRuntimeTool[tools.Count];
        for (var i = 0; i < tools.Count; i++)
        {
            var runtime = ToRuntimeTool(tools[i]);
            runtimeTools[i] = runtime;
            lookup[runtime] = tools[i];
        }

        var filtered = McpRuntimeService.FilterByQuery(runtimeTools, query);
        return filtered.Count == 0 ? [] : [.. filtered.Select(tool => lookup[tool])];
    }

    /// <summary>
    /// Determines whether a single tool descriptor matches a search query using CodeAlta's matcher.
    /// </summary>
    /// <param name="tool">The tool descriptor.</param>
    /// <param name="query">The search query.</param>
    /// <returns><see langword="true"/> if matched; otherwise <see langword="false"/>.</returns>
    public static bool MatchesQuery(NoeMcpToolDescriptor tool, string? query)
    {
        ArgumentNullException.ThrowIfNull(tool);
        return McpRuntimeService.MatchesQuery(ToRuntimeTool(tool), query);
    }

    /// <summary>
    /// Forwards a tool call to a connected <see cref="McpClient"/>, propagating W3C <c>traceparent</c>/<c>tracestate</c>
    /// in MCP request <c>_meta</c>, enforcing an optional timeout, and returning a secret-redacted result or diagnostic.
    /// </summary>
    /// <param name="client">The connected MCP SDK client.</param>
    /// <param name="toolName">The MCP tool name to invoke.</param>
    /// <param name="arguments">Optional tool arguments.</param>
    /// <param name="options">Optional forwarding, timeout, trace context, and redaction options.</param>
    /// <param name="cancellationToken">Cancels the tool call.</param>
    /// <returns>A <see cref="NoeMcpToolForwardOutcome"/> with either the redacted result or a secret-safe diagnostic.</returns>
    public static async Task<NoeMcpToolForwardOutcome> ForwardToolCallAsync(
        McpClient client,
        string toolName,
        IReadOnlyDictionary<string, object?>? arguments = null,
        NoeMcpToolForwardOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentException.ThrowIfNullOrWhiteSpace(toolName);

        var serverKey = string.IsNullOrWhiteSpace(options?.ServerKey) ? "mcp" : options.ServerKey.Trim();
        var trimmedTool = toolName.Trim();
        var alias = string.IsNullOrWhiteSpace(options?.ToolAlias)
            ? FormatToolAlias(SanitizeAliasPart(serverKey), SanitizeAliasPart(trimmedTool))
            : options.ToolAlias.Trim();

        var requestOptions = McpTraceContextAdapter.CreateRequestOptions(
            options?.Meta,
            options?.TraceParent,
            options?.TraceState,
            options?.ProgressToken,
            options?.OverwriteTraceContext ?? false);

        using var timeoutCts = options?.Timeout is { } timeout && timeout > TimeSpan.Zero
            ? CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
            : null;
        if (timeoutCts is not null)
        {
            timeoutCts.CancelAfter(options!.Timeout!.Value);
        }

        var effectiveToken = timeoutCts?.Token ?? cancellationToken;
        try
        {
            var rawResult = await client.CallToolAsync(
                trimmedTool,
                arguments,
                progress: null,
                options: requestOptions,
                cancellationToken: effectiveToken).ConfigureAwait(false);
            var converted = ConvertToolCallResult(
                serverKey,
                trimmedTool,
                alias,
                rawResult,
                options?.MaxOutputChars ?? DefaultMaxToolOutputChars,
                options?.UiResourceUri);
            return new NoeMcpToolForwardOutcome { Result = converted };
        }
        catch (OperationCanceledException) when (timeoutCts is not null && !cancellationToken.IsCancellationRequested)
        {
            var timeoutMs = (long)Math.Ceiling(options!.Timeout!.Value.TotalMilliseconds);
            return new NoeMcpToolForwardOutcome
            {
                Diagnostic = new NoeMcpDiagnostic
                {
                    Code = "tool_timeout",
                    Server = serverKey,
                    Tool = trimmedTool,
                    Message = $"MCP tool '{trimmedTool}' on server '{serverKey}' did not finish within {timeoutMs} ms.",
                },
            };
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested && McpRuntimeService.IsRuntimeException(ex))
        {
            var baseMessage = ex.GetBaseException().Message;
            if (options?.DiagnosticRedactor is { } redactor)
            {
                baseMessage = redactor(baseMessage);
            }

            return new NoeMcpToolForwardOutcome
            {
                Diagnostic = new NoeMcpDiagnostic
                {
                    Code = "tool_call_failed",
                    Server = serverKey,
                    Tool = trimmedTool,
                    Message = McpRedactor.RedactValue(null, baseMessage),
                },
            };
        }
    }

    /// <summary>
    /// Converts and secret-redacts a raw MCP SDK <see cref="CallToolResult"/> using CodeAlta's output-budgeted
    /// converter while preserving bounded MCP Apps view payloads when <paramref name="uiResourceUri"/> is provided.
    /// </summary>
    /// <param name="serverKey">The logical MCP server key.</param>
    /// <param name="toolName">The MCP tool name.</param>
    /// <param name="alias">The model-facing tool alias.</param>
    /// <param name="result">The raw MCP SDK tool call result.</param>
    /// <param name="maxOutputChars">Maximum output character budget for text and structured content.</param>
    /// <param name="uiResourceUri">Optional <c>ui://</c> MCP Apps resource URI declared by the tool.</param>
    /// <returns>The converted, secret-redacted result.</returns>
    public static NoeMcpToolCallResult ConvertToolCallResult(
        string serverKey,
        string toolName,
        string alias,
        CallToolResult result,
        int maxOutputChars = DefaultMaxToolOutputChars,
        string? uiResourceUri = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serverKey);
        ArgumentException.ThrowIfNullOrWhiteSpace(toolName);
        ArgumentException.ThrowIfNullOrWhiteSpace(alias);
        ArgumentNullException.ThrowIfNull(result);

        var placeholderTool = new McpRuntimeTool
        {
            Server = serverKey,
            Name = toolName,
            Alias = alias,
            InputSchema = ParseClonedElement(MinimalFallbackSchemaJson),
            UiResourceUri = uiResourceUri,
        };
        var converted = McpRuntimeService.ConvertToolResult(placeholderTool, result, maxOutputChars);
        return new NoeMcpToolCallResult
        {
            Server = converted.Server,
            Name = converted.Name,
            Alias = converted.Alias,
            IsError = converted.IsError,
            Content = converted.Content.Count == 0
                ? []
                : [.. converted.Content.Select(static block => new NoeMcpContentBlock
                {
                    Type = block.Type,
                    Text = block.Text,
                    MimeType = block.MimeType,
                    Summary = block.Summary,
                    ImageBase64 = block.ImageBase64,
                })],
            ContentText = converted.ContentText,
            StructuredContent = converted.StructuredContent,
            Truncated = converted.Truncated,
            App = converted.App is { } app
                ? new NoeMcpAppResult(app.ResourceUri, app.StructuredContent, app.Meta, app.Content)
                : null,
        };
    }

    /// <summary>
    /// Recursively redacts secret-bearing string properties inside a JSON payload.
    /// </summary>
    /// <param name="element">The JSON element to redact.</param>
    /// <returns>A cloned JSON element with sensitive values replaced by <c>[redacted]</c>.</returns>
    public static JsonElement RedactStructuredContent(JsonElement element)
        => McpRuntimeService.RedactJsonElement(element, propertyName: null);

    /// <summary>Creates the client capability object advertised for MCP Apps (<c>io.modelcontextprotocol/ui</c>).</summary>
    /// <returns>A <see cref="JsonObject"/> declaring MCP Apps MIME support.</returns>
    public static JsonObject CreateAppsCapability()
        => McpApps.CreateCapability();

    /// <summary>
    /// Reads MCP Apps view URI and visibility metadata from a tool's <c>_meta</c> object.
    /// </summary>
    /// <param name="meta">The tool's <c>_meta</c> JSON object, or <see langword="null"/>.</param>
    /// <returns>Parsed view URI and model/app visibility flags.</returns>
    public static NoeMcpToolAppMeta ReadToolAppMeta(JsonObject? meta)
    {
        var (uri, visibility) = McpApps.ReadToolMeta(meta);
        return new NoeMcpToolAppMeta(
            uri,
            visibility,
            McpApps.IsVisibleToModel(visibility),
            McpApps.IsVisibleToApp(visibility));
    }

    /// <summary>Determines whether a URI is a valid MCP Apps <c>ui://</c> view resource URI.</summary>
    /// <param name="uri">The candidate resource URI.</param>
    /// <returns><see langword="true"/> if valid; otherwise <see langword="false"/>.</returns>
    public static bool IsAppResourceUri(string? uri)
        => McpApps.IsResourceUri(uri);

    /// <summary>Determines whether a MIME type matches the MCP Apps HTML view profile.</summary>
    /// <param name="mimeType">The candidate MIME type.</param>
    /// <returns><see langword="true"/> if it matches; otherwise <see langword="false"/>.</returns>
    public static bool IsAppHtmlMimeType(string? mimeType)
        => McpApps.IsHtmlMimeType(mimeType);

    /// <summary>Reads MCP Apps CSP and display metadata from a resource's <c>_meta.ui</c> object.</summary>
    /// <param name="ui">The <c>_meta.ui</c> JSON object, or <see langword="null"/>.</param>
    /// <returns>Parsed <see cref="McpAppResourceMeta"/>.</returns>
    public static McpAppResourceMeta ReadAppResourceMeta(JsonObject? ui)
        => McpApps.ReadResourceMeta(ui);

    /// <summary>
    /// Normalizes MCP server instructions (trimmed, LF line endings, control characters stripped, bounded to
    /// <see cref="InstructionsMaximumChars"/>).
    /// </summary>
    /// <param name="instructions">Raw instructions text from server initialization.</param>
    /// <returns>The normalized instructions, or <see langword="null"/> if blank.</returns>
    public static string? NormalizeServerInstructions(string? instructions)
        => McpServerInstructions.Normalize(instructions);

    /// <summary>
    /// Formats normalized per-server instructions deterministically into prompt text with tag-injection escaping
    /// and provenance framing, bounded to <see cref="InstructionsMaximumPromptChars"/>.
    /// </summary>
    /// <param name="instructions">Normalized instructions keyed by server key.</param>
    /// <returns>The formatted prompt block, or <see langword="null"/> when empty.</returns>
    public static string? FormatInstructionsPrompt(IReadOnlyDictionary<string, string> instructions)
    {
        ArgumentNullException.ThrowIfNull(instructions);
        return McpServerInstructions.FormatPrompt(instructions);
    }

    /// <summary>
    /// Orders and budgets server instructions to fit within <see cref="InstructionsMaximumRecordBytes"/>.
    /// </summary>
    /// <param name="instructions">Normalized instructions keyed by server key.</param>
    /// <returns>Ordered server/instructions pairs where entries exceeding the byte budget carry <see langword="null"/>.</returns>
    public static IReadOnlyList<(string Server, string? Instructions)> BudgetInstructionsForRecord(
        IEnumerable<KeyValuePair<string, string>> instructions)
    {
        ArgumentNullException.ThrowIfNull(instructions);
        return McpServerInstructions.ForRecord(instructions);
    }

    private static McpRuntimeTool ToRuntimeTool(NoeMcpToolDescriptor tool) => new()
    {
        Server = tool.Server,
        Name = tool.Name,
        Alias = tool.Alias,
        Title = tool.Title,
        Description = tool.Description,
        InputSchema = tool.InputSchema,
        OutputSchema = tool.OutputSchema,
        ReadOnly = tool.ReadOnly,
        Enabled = tool.Enabled,
        DisabledReason = tool.DisabledReason,
        UiResourceUri = tool.UiResourceUri,
        Visibility = tool.Visibility,
        ServerVersion = tool.ServerVersion,
    };

    private static JsonElement ParseClonedElement(string json)
    {
        using var document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }
}
