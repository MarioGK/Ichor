using System.Text.Json;

namespace Noe.Web.Projections.Live;

/// <summary>MCP request handling shared by all transports. The caller supplies the verified workspace context.</summary>
public sealed class NoeMcpHandler(NoeToolCatalog catalog)
{
    private const string ProtocolVersion = "2025-11-25";
    public const int MaxRequestBytes = 64 * 1024;
    private static readonly object[] Tools =
    [
        new
        {
            name = "search_tool",
            description = "Search the available Noe actions in this workspace and thread.",
            inputSchema = new
            {
                type = "object",
                properties = new { query = new { type = "string" }, cursor = new { type = "string" }, limit = new { type = "integer", minimum = 1, maximum = 50 } },
                additionalProperties = false
            },
            annotations = new { readOnlyHint = true }
        },
        new
        {
            name = "explain_tool",
            description = "Describe an available action and show its argument schema.",
            inputSchema = new
            {
                type = "object",
                properties = new { name = new { type = "string" } },
                required = new[] { "name" },
                additionalProperties = false
            },
            annotations = new { readOnlyHint = true }
        },
        new
        {
            name = "execute_tool",
            description = "Run an available Noe action using its declared arguments and current permissions.",
            inputSchema = new
            {
                type = "object",
                properties = new { name = new { type = "string" }, arguments = new { type = "object" } },
                required = new[] { "name" },
                additionalProperties = false
            }
        }
    ];

    public static string ToolDefinitionsJson => JsonSerializer.Serialize(Tools);

    public async Task<object?> HandleAsync(NoeToolContext context, JsonElement request, CancellationToken ct)
    {
        JsonElement? id = null;
        if (request.ValueKind != JsonValueKind.Object)
            return Error(id, -32600, "Invalid request.");
        if (request.TryGetProperty("id", out var idValue))
        {
            if (idValue.ValueKind is not (JsonValueKind.String or JsonValueKind.Number))
                return Error(id, -32600, "Invalid request ID.");
            id = idValue;
        }
        if (Text(request, "jsonrpc") != "2.0" || Text(request, "method") is not { Length: > 0 } method)
            return Error(id, -32600, "Invalid request.");
        if (id is null)
            return null;
        var parameters = request.TryGetProperty("params", out var supplied) ? supplied : default;
        if (parameters.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Object))
            return Error(id, -32602, "Invalid parameters.");

        switch (method)
        {
            case "initialize":
                if (Text(parameters, "protocolVersion") is not { Length: > 0 } requested)
                    return Error(id, -32602, "A protocol version is required.");
                return Result(id, new
                {
                    protocolVersion = requested is "2025-03-26" or "2025-06-18" ? requested : ProtocolVersion,
                    capabilities = new { tools = new { listChanged = false } },
                    serverInfo = new { name = "noe", version = "1.0.0" }
                });
            case "ping":
                return Result(id, new { });
            case "tools/list":
                return Result(id, new { tools = Tools });
            case "tools/call":
                var tool = Text(parameters, "name");
                if (tool is not ("search_tool" or "explain_tool" or "execute_tool"))
                    return Error(id, -32602, "Unknown or missing tool name.");
                var arguments = parameters.TryGetProperty("arguments", out var args) ? args : default;
                if (arguments.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Object))
                    return Error(id, -32602, "Tool arguments must be an object.");
                var outcome = await catalog.InvokeAsync(context, tool, arguments, ct);
                using (var document = JsonDocument.Parse(outcome))
                {
                    var structured = document.RootElement.Clone();
                    return Result(id, new
                    {
                        content = new[] { new { type = "text", text = outcome } },
                        structuredContent = structured,
                        isError = structured.TryGetProperty("error", out _)
                    });
                }
            default:
                return Error(id, -32601, "Method not found.");
        }
    }

    private static object Result(JsonElement? id, object result) => new { jsonrpc = "2.0", id, result };

    private static object Error(JsonElement? id, int code, string message) => new { jsonrpc = "2.0", id, error = new { code, message } };

    private static string? Text(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value)
            && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}
