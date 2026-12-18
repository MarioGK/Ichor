using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Noe.Primitives;

namespace Noe.Provider.Antigravity.Elicitation;

public enum AntigravityElicitationFieldKind { SingleSelect, MultiSelect, Text, Number, Integer, Boolean }

public enum AntigravityElicitationAction { Accept, Decline, Cancel }

/// <summary>One selectable choice (<c>const</c> value plus its label).</summary>
public sealed record AntigravityElicitationOption(string Value, string Title, string? Description);

/// <summary>
/// One form field from <c>requestedSchema.properties</c>. <see cref="OtherOf"/> names the question a <c>qN_other</c>
/// free-text companion belongs to. <see cref="IsSecret"/> fields are never logged or echoed.
/// </summary>
public sealed record AntigravityElicitationField(
    string Key,
    string? Title,
    string? Description,
    AntigravityElicitationFieldKind Kind,
    IReadOnlyList<AntigravityElicitationOption> Options,
    bool Required,
    bool IsSecret,
    string? OtherOf);

/// <summary>
/// A structured <c>elicitation/create</c> form bound to its owner <c>(ThreadId, OwnerEpoch)</c> and run, ready for Noe's
/// "Needs you" queue. Fields are in ordinal key order (<c>q1, q10, q2</c>), matching the agent's lexical ordering.
/// </summary>
public sealed record AntigravityElicitationRequest(
    ProviderInstanceId InstanceId,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    RunId? RunId,
    ProviderThreadId NativeSessionId,
    string Mode,
    string Message,
    IReadOnlyList<AntigravityElicitationField> Fields)
{
    public AntigravityElicitationField? Find(string key) =>
        Fields.FirstOrDefault(f => string.Equals(f.Key, key, StringComparison.Ordinal));
}

/// <summary>An answer value. <see cref="ToString"/> never prints the raw value.</summary>
public sealed record AntigravityElicitationValue
{
    private AntigravityElicitationValue() { }

    public string? Text { get; private init; }
    public IReadOnlyList<string>? Items { get; private init; }
    public bool? Flag { get; private init; }
    public decimal? Number { get; private init; }

    public static AntigravityElicitationValue Of(string text) => new() { Text = text ?? throw new ArgumentNullException(nameof(text)) };
    public static AntigravityElicitationValue Of(IEnumerable<string> items) => new() { Items = items?.ToArray() ?? throw new ArgumentNullException(nameof(items)) };
    public static AntigravityElicitationValue Of(bool flag) => new() { Flag = flag };
    public static AntigravityElicitationValue Of(decimal number) => new() { Number = number };

    public override string ToString() => "<redacted>";
}

/// <summary>The handler's decision. <see cref="ToString"/> lists keys only, never values.</summary>
public sealed record AntigravityElicitationResponse(
    AntigravityElicitationAction Action,
    IReadOnlyDictionary<string, AntigravityElicitationValue>? Content)
{
    public static AntigravityElicitationResponse Accept(IReadOnlyDictionary<string, AntigravityElicitationValue> content) =>
        new(AntigravityElicitationAction.Accept, content ?? throw new ArgumentNullException(nameof(content)));

    public static AntigravityElicitationResponse Decline() => new(AntigravityElicitationAction.Decline, null);

    public static AntigravityElicitationResponse Cancel() => new(AntigravityElicitationAction.Cancel, null);

    public override string ToString() =>
        Content is null
            ? Action.ToString()
            : $"{Action} [{string.Join(", ", Content.Keys.Order(StringComparer.Ordinal))}]";
}

/// <summary>Maps an Antigravity form to Noe's "Needs you" queue and returns the user's answer.</summary>
public interface IAntigravityElicitationHandler
{
    Task<AntigravityElicitationResponse> HandleAsync(AntigravityElicitationRequest request, CancellationToken ct);
}

/// <summary>Parses <c>requestedSchema</c>, validates answers against it, and renders redacted summaries.</summary>
public static partial class AntigravityElicitationSchema
{
    public const int MaxTextLength = 16 * 1024;

    /// <summary>Parses form fields. Returns false (with a reason) for any schema this adapter cannot render faithfully.</summary>
    public static bool TryParseFields(JsonElement requestedSchema, out IReadOnlyList<AntigravityElicitationField> fields, out string? error)
    {
        fields = [];
        error = null;
        if (requestedSchema.ValueKind != JsonValueKind.Object
            || !requestedSchema.TryGetProperty("properties", out var properties)
            || properties.ValueKind != JsonValueKind.Object)
        {
            error = "requestedSchema must be an object with properties.";
            return false;
        }

        var required = new HashSet<string>(StringComparer.Ordinal);
        if (requestedSchema.TryGetProperty("required", out var req) && req.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in req.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String)
                    required.Add(item.GetString()!);
            }
        }

        var keys = properties.EnumerateObject().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
        var list = new List<AntigravityElicitationField>();
        foreach (var property in properties.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal))
        {
            if (property.Value.ValueKind != JsonValueKind.Object)
            {
                error = $"Field '{property.Name}' schema is not an object.";
                return false;
            }

            var schema = property.Value;
            var type = GetString(schema, "type");
            var title = GetString(schema, "title");
            var description = GetString(schema, "description");
            AntigravityElicitationFieldKind kind;
            IReadOnlyList<AntigravityElicitationOption> options = [];
            switch (type)
            {
                case "string":
                    options = ReadOptions(schema);
                    kind = options.Count > 0 ? AntigravityElicitationFieldKind.SingleSelect : AntigravityElicitationFieldKind.Text;
                    break;
                case "array":
                    if (!schema.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Object)
                    {
                        error = $"Field '{property.Name}' is an array without an items schema.";
                        return false;
                    }

                    options = ReadOptions(items);
                    if (options.Count == 0)
                    {
                        error = $"Field '{property.Name}' is an array without enumerated choices.";
                        return false;
                    }

                    kind = AntigravityElicitationFieldKind.MultiSelect;
                    break;
                case "number":
                    kind = AntigravityElicitationFieldKind.Number;
                    break;
                case "integer":
                    kind = AntigravityElicitationFieldKind.Integer;
                    break;
                case "boolean":
                    kind = AntigravityElicitationFieldKind.Boolean;
                    break;
                default:
                    error = $"Field '{property.Name}' has unsupported type '{type ?? "<none>"}'.";
                    return false;
            }

            string? otherOf = null;
            if (property.Name.EndsWith("_other", StringComparison.Ordinal))
            {
                var baseKey = property.Name[..^"_other".Length];
                if (keys.Contains(baseKey))
                    otherOf = baseKey;
            }

            list.Add(new AntigravityElicitationField(
                property.Name,
                title,
                description,
                kind,
                options,
                required.Contains(property.Name),
                IsSecretField(property.Name, schema),
                otherOf));
        }

        fields = list;
        return true;
    }

    /// <summary>Validates an accepted answer and renders the wire <c>content</c> object (keys in ordinal order).</summary>
    public static bool TryBuildContent(
        AntigravityElicitationRequest request,
        IReadOnlyDictionary<string, AntigravityElicitationValue> content,
        out JsonObject? wire,
        out string? error)
    {
        wire = null;
        error = null;
        var result = new JsonObject();
        foreach (var (key, value) in content.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            var field = request.Find(key);
            if (field is null)
            {
                error = $"Answer names unknown field '{key}'.";
                return false;
            }

            if (!TryRenderValue(field, value, out var node, out error))
                return false;
            result[key] = node;
        }

        foreach (var field in request.Fields.Where(f => f.Required))
        {
            if (!content.TryGetValue(field.Key, out var value) || IsEmpty(value))
            {
                error = $"Required field '{field.Key}' is missing.";
                return false;
            }
        }

        wire = result;
        return true;
    }

    /// <summary>
    /// A log-safe summary: choice values are shown (they are schema constants), free text only by length, and secret
    /// fields as <c>***</c>.
    /// </summary>
    public static string DescribeRedacted(AntigravityElicitationRequest request, AntigravityElicitationResponse response)
    {
        var sb = new StringBuilder(response.Action.ToString().ToLowerInvariant());
        if (response.Content is null)
            return sb.ToString();
        foreach (var (key, value) in response.Content.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            var field = request.Find(key);
            sb.Append(' ').Append(key).Append('=');
            if (field is null || field.IsSecret)
                sb.Append("***");
            else if (field.Kind is AntigravityElicitationFieldKind.SingleSelect && value.Text is { } choice && field.Options.Any(o => o.Value == choice))
                sb.Append(choice);
            else if (field.Kind is AntigravityElicitationFieldKind.MultiSelect && value.Items is { } items && items.All(i => field.Options.Any(o => o.Value == i)))
                sb.Append('[').Append(string.Join(',', items)).Append(']');
            else if (value.Flag is { } flag)
                sb.Append(flag ? "true" : "false");
            else if (value.Text is { } text)
                sb.Append(CultureInfo.InvariantCulture, $"<text:{text.Length}>");
            else
                sb.Append("<value>");
        }

        return sb.ToString();
    }

    private static bool TryRenderValue(AntigravityElicitationField field, AntigravityElicitationValue value, out JsonNode? node, out string? error)
    {
        node = null;
        error = null;
        switch (field.Kind)
        {
            case AntigravityElicitationFieldKind.SingleSelect:
                if (value.Text is not { } choice || !field.Options.Any(o => o.Value == choice))
                {
                    error = $"Field '{field.Key}' must be one of its choices.";
                    return false;
                }

                node = JsonValue.Create(choice);
                return true;
            case AntigravityElicitationFieldKind.MultiSelect:
                if (value.Items is not { } items
                    || items.Distinct(StringComparer.Ordinal).Count() != items.Count
                    || !items.All(i => field.Options.Any(o => o.Value == i)))
                {
                    error = $"Field '{field.Key}' must be distinct choices from its options.";
                    return false;
                }

                var array = new JsonArray();
                foreach (var item in items)
                    array.Add((JsonNode?)JsonValue.Create(item));
                node = array;
                return true;
            case AntigravityElicitationFieldKind.Text:
                if (value.Text is not { } text || text.Length > MaxTextLength)
                {
                    error = $"Field '{field.Key}' must be text up to {MaxTextLength} characters.";
                    return false;
                }

                node = JsonValue.Create(text);
                return true;
            case AntigravityElicitationFieldKind.Number:
            case AntigravityElicitationFieldKind.Integer:
                if (value.Number is not { } number || (field.Kind == AntigravityElicitationFieldKind.Integer && decimal.Truncate(number) != number))
                {
                    error = $"Field '{field.Key}' must be a {(field.Kind == AntigravityElicitationFieldKind.Integer ? "whole number" : "number")}.";
                    return false;
                }

                node = JsonValue.Create(number);
                return true;
            case AntigravityElicitationFieldKind.Boolean:
                if (value.Flag is not { } flag)
                {
                    error = $"Field '{field.Key}' must be true or false.";
                    return false;
                }

                node = JsonValue.Create(flag);
                return true;
            default:
                error = $"Field '{field.Key}' has an unsupported kind.";
                return false;
        }
    }

    private static bool IsEmpty(AntigravityElicitationValue value) =>
        (value.Text is not null && value.Text.Length == 0) || (value.Items is not null && value.Items.Count == 0);

    private static IReadOnlyList<AntigravityElicitationOption> ReadOptions(JsonElement schema)
    {
        var options = new List<AntigravityElicitationOption>();
        foreach (var keyword in (ReadOnlySpan<string>)["oneOf", "anyOf"])
        {
            if (!schema.TryGetProperty(keyword, out var choices) || choices.ValueKind != JsonValueKind.Array)
                continue;
            foreach (var choice in choices.EnumerateArray())
            {
                if (choice.ValueKind == JsonValueKind.Object && choice.TryGetProperty("const", out var c) && c.ValueKind == JsonValueKind.String)
                    options.Add(new AntigravityElicitationOption(c.GetString()!, GetString(choice, "title") ?? c.GetString()!, GetString(choice, "description")));
            }
        }

        if (options.Count == 0 && schema.TryGetProperty("enum", out var values) && values.ValueKind == JsonValueKind.Array)
        {
            foreach (var value in values.EnumerateArray())
            {
                if (value.ValueKind == JsonValueKind.String)
                    options.Add(new AntigravityElicitationOption(value.GetString()!, value.GetString()!, null));
            }
        }

        return options;
    }

    private static bool IsSecretField(string key, JsonElement schema)
    {
        if (GetString(schema, "format") is "password")
            return true;
        if (schema.TryGetProperty("writeOnly", out var writeOnly) && writeOnly.ValueKind == JsonValueKind.True)
            return true;
        return SecretNamePattern().IsMatch(key) || (GetString(schema, "title") is { } title && SecretNamePattern().IsMatch(title));
    }

    private static string? GetString(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    [GeneratedRegex(@"pass(word|phrase)|secret|token|api[\s_-]?key|credential|private[\s_-]?key", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SecretNamePattern();
}
