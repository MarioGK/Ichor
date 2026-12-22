using System.Globalization;
using System.Text.Json;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog(IServiceProvider services)
{
    private static readonly JsonElement EmptyArguments = JsonSerializer.SerializeToElement(new { });
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private const int MaxResponseChars = 32 * 1024;

    public async Task<string> InvokeAsync(NoeToolContext context, string name, JsonElement arguments, CancellationToken ct)
    {
        try
        {
            ct.ThrowIfCancellationRequested();
            if (arguments.ValueKind == JsonValueKind.Undefined)
                arguments = EmptyArguments;
            if (arguments.ValueKind != JsonValueKind.Object || arguments.GetRawText().Length > NoeMcpHandler.MaxRequestBytes ||
                name is not ("search_tool" or "explain_tool" or "execute_tool"))
                return Error("invalid_arguments");

            var viewer = await context.AuthorizeAsync(ct);
            if (viewer is null || viewer.WorkspaceId != context.Workspace)
                return Error("forbidden");

            var actions = Enumerate(context).Where(op => !op.Writes || (context.AllowWrites &&
                viewer.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator)).ToArray();
            if (name == "search_tool")
                return Search(arguments, actions);
            if (Text(arguments, "name") is not { Length: > 0 and <= 128 } action ||
                actions.FirstOrDefault(op => op.Name == action) is not { } operation)
                return Error("unknown_action");

            using var schema = JsonDocument.Parse(operation.Schema);
            if (name == "explain_tool")
                return JsonSerializer.Serialize(new { operation.Name, operation.Description, operation.Writes, inputSchema = schema.RootElement }, Json);

            var input = arguments.TryGetProperty("arguments", out var supplied) ? supplied : EmptyArguments;
            if (input.ValueKind != JsonValueKind.Object || !Matches(input, schema.RootElement))
                return Error("invalid_arguments");
            if (operation.Writes)
                await context.RequireWriteAsync(ct);
            var result = await operation.Run(viewer, input, ct);
            var encoded = JsonSerializer.Serialize(new { result }, Json);
            return encoded.Length <= MaxResponseChars ? encoded : Error("response_too_large");
        }
        catch (UnauthorizedAccessException)
        {
            return Error("forbidden");
        }
        // These carry a fixed reason code. Any other message could hold internal detail.
        catch (Exception ex) when (ex is LiveCommandException or BotIntelligenceException)
        {
            return Error(ex.Message);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException &&
            (ex is not OperationCanceledException || !ct.IsCancellationRequested))
        {
            return Error("action_failed");
        }
    }

    /// <summary>True for a known operation that changes nothing, so it can be repeated safely.</summary>
    public bool IsReadOnly(NoeToolContext context, string action) =>
        Enumerate(context).FirstOrDefault(op => op.Name == action) is { Writes: false };

    private static string Search(JsonElement input, IEnumerable<NoeOperation> operations)
    {
        var query = Text(input, "query") ?? "";
        if (query.Length > 128 || input.TryGetProperty("query", out var q) && q.ValueKind != JsonValueKind.String)
            return Error("invalid_query");
        int offset = 0;
        if (input.TryGetProperty("cursor", out _) &&
            (!int.TryParse(Text(input, "cursor"), NumberStyles.None, CultureInfo.InvariantCulture, out offset) || offset > 10_000))
            return Error("invalid_cursor");
        int limit = 15;
        if (input.TryGetProperty("limit", out var provided) &&
            (provided.ValueKind != JsonValueKind.Number || !provided.TryGetInt32(out limit) || limit is < 1 or > 50))
            return Error("invalid_limit");
        var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var page = operations
            .Where(op => words.All(w => op.Name.Contains(w, StringComparison.OrdinalIgnoreCase) ||
                op.Description.Contains(w, StringComparison.OrdinalIgnoreCase)))
            .OrderBy(op => op.Name, StringComparer.Ordinal)
            .Skip(offset).Take(limit + 1).ToArray();
        return JsonSerializer.Serialize(new
        {
            actions = page.Take(limit).Select(op => new { op.Name, op.Description, op.Writes }),
            nextCursor = page.Length > limit ? (offset + limit).ToString(CultureInfo.InvariantCulture) : null
        }, Json);
    }

    // Operations use a bounded subset of JSON Schema. Validate at the execution boundary
    // so an omitted or mistyped value cannot reach a mutation.
    private static bool Matches(JsonElement value, JsonElement schema)
    {
        var type = Text(schema, "type");
        if (schema.TryGetProperty("enum", out var choices) &&
            !choices.EnumerateArray().Any(choice => JsonElement.DeepEquals(choice, value)))
            return false;

        switch (type)
        {
            case "object":
                if (value.ValueKind != JsonValueKind.Object)
                    return false;
                if (schema.TryGetProperty("required", out var required) &&
                    required.EnumerateArray().Any(field => !value.TryGetProperty(field.GetString()!, out _)))
                    return false;
                schema.TryGetProperty("properties", out var properties);
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var property in value.EnumerateObject())
                {
                    if (!seen.Add(property.Name) || properties.ValueKind != JsonValueKind.Object ||
                        !properties.TryGetProperty(property.Name, out var propertySchema) ||
                        !Matches(property.Value, propertySchema))
                        return false;
                }
                return true;
            case "array":
                return value.ValueKind == JsonValueKind.Array &&
                    InRange(value.GetArrayLength(), schema, "minItems", "maxItems") &&
                    (!schema.TryGetProperty("items", out var items) || value.EnumerateArray().All(item => Matches(item, items)));
            case "string":
                return value.ValueKind == JsonValueKind.String &&
                    InRange(value.GetString()!.Length, schema, "minLength", "maxLength");
            case "integer":
                return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var integer) &&
                    InRange(integer, schema, "minimum", "maximum");
            case "number":
                return value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) &&
                    double.IsFinite(number) && InRange(number, schema, "minimum", "maximum");
            case "boolean":
                return value.ValueKind is JsonValueKind.True or JsonValueKind.False;
            case "null":
                return value.ValueKind == JsonValueKind.Null;
            case null:
                return schema.ValueKind == JsonValueKind.Object && !schema.TryGetProperty("type", out _);
            default:
                return false;
        }
    }

    private static bool InRange(double value, JsonElement schema, string min, string max) =>
        (!schema.TryGetProperty(min, out var minimum) || value >= minimum.GetDouble()) &&
        (!schema.TryGetProperty(max, out var maximum) || value <= maximum.GetDouble());

    private static string? Text(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value)
            && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static string Error(string code) => JsonSerializer.Serialize(new { error = code });
}
