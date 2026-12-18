using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Text.Json;
using Json.Pointer;

namespace Noe.Events.Filtering;

/// <summary>
/// Result of matching an event against a registered handler in <see cref="JsonPointerFilterEngine"/>.
/// </summary>
public readonly record struct FilterMatchResult(string HandlerId, EventRouteMode RouteMode);

/// <summary>
/// Zero-code-execution RFC 6901 JSON-Pointer scalar filter engine (§16.2).
/// Enforces a hard cap of <see cref="MaxFiltersPerHandler"/> (128) filters per handler,
/// pre-compiles pointers once on registration, and evaluates with all-must-match semantics.
/// </summary>
public sealed class JsonPointerFilterEngine
{
    public const int MaxFiltersPerHandler = 128;

    private readonly ConcurrentDictionary<string, CompiledFilterSet> _handlers = new(StringComparer.Ordinal);

    /// <summary>
    /// Pre-compiles a filter set without registering it in the engine registry.
    /// Rejects filter lists exceeding <see cref="MaxFiltersPerHandler"/> (128) or containing invalid JSON pointers.
    /// </summary>
    public static CompiledFilterSet Compile(
        string handlerId,
        IReadOnlyCollection<ScalarFilterRule> rules,
        EventRouteMode routeMode = EventRouteMode.React)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        ArgumentNullException.ThrowIfNull(rules);

        if (rules.Count > MaxFiltersPerHandler)
        {
            throw new ArgumentOutOfRangeException(
                nameof(rules),
                rules.Count,
                $"Handler '{handlerId}' defines {rules.Count} filters, exceeding the maximum of {MaxFiltersPerHandler} scalar filters per handler.");
        }

        var compiled = ImmutableArray.CreateBuilder<CompiledFilterRule>(rules.Count);
        foreach (var rule in rules)
        {
            compiled.Add(CompileRule(rule));
        }

        return new CompiledFilterSet(handlerId, routeMode, compiled.MoveToImmutable());
    }

    /// <summary>
    /// Parses and compiles a JSON filter object (e.g., <c>{ "/payload/draft": false, "/payload/baseRef": "main" }</c>
    /// or explicit operator objects <c>{ "/payload/label": { "in": ["bug", "ci"] } }</c>).
    /// </summary>
    public static CompiledFilterSet CompileFromJsonObject(
        string handlerId,
        JsonElement filterObject,
        EventRouteMode routeMode = EventRouteMode.React)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        if (filterObject.ValueKind != JsonValueKind.Object)
        {
            throw new ArgumentException("Filter definition must be a JSON object.", nameof(filterObject));
        }

        var rules = new List<ScalarFilterRule>();
        foreach (var property in filterObject.EnumerateObject())
        {
            if (rules.Count >= MaxFiltersPerHandler)
            {
                throw new ArgumentOutOfRangeException(
                    nameof(filterObject),
                    $"Handler '{handlerId}' exceeds the maximum of {MaxFiltersPerHandler} scalar filters per handler.");
            }

            rules.Add(ParseJsonRule(property.Name, property.Value));
        }

        return Compile(handlerId, rules, routeMode);
    }

    /// <summary>
    /// Registers (or replaces) a handler's pre-compiled scalar filter set.
    /// Rejects registration if <paramref name="rules"/> exceeds 128 items or contains invalid syntax.
    /// </summary>
    public CompiledFilterSet Register(
        string handlerId,
        IReadOnlyCollection<ScalarFilterRule> rules,
        EventRouteMode routeMode = EventRouteMode.React)
    {
        var compiled = Compile(handlerId, rules, routeMode);
        _handlers[handlerId] = compiled;
        return compiled;
    }

    /// <summary>
    /// Registers (or replaces) a handler's filter set parsed from a JSON object.
    /// </summary>
    public CompiledFilterSet RegisterFromJsonObject(
        string handlerId,
        JsonElement filterObject,
        EventRouteMode routeMode = EventRouteMode.React)
    {
        var compiled = CompileFromJsonObject(handlerId, filterObject, routeMode);
        _handlers[handlerId] = compiled;
        return compiled;
    }

    public bool Unregister(string handlerId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        return _handlers.TryRemove(handlerId, out _);
    }

    public bool TryGetCompiled(string handlerId, out CompiledFilterSet? filterSet)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        return _handlers.TryGetValue(handlerId, out filterSet);
    }

    /// <summary>
    /// Evaluates the registered handler's pre-compiled filter set against <paramref name="document"/>.
    /// Returns <see langword="false"/> if the handler is not registered or any filter fails.
    /// </summary>
    public bool Matches(string handlerId, JsonElement document)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        return _handlers.TryGetValue(handlerId, out var compiled) && compiled.Matches(document);
    }

    /// <summary>
    /// Evaluates a pre-compiled filter set directly against <paramref name="document"/>.
    /// </summary>
    public static bool Matches(CompiledFilterSet filterSet, JsonElement document)
    {
        ArgumentNullException.ThrowIfNull(filterSet);
        return filterSet.Matches(document);
    }

    /// <summary>
    /// Evaluates all registered handlers against <paramref name="document"/> and returns every matching handler with its route mode.
    /// </summary>
    public IReadOnlyList<FilterMatchResult> EvaluateAll(JsonElement document)
    {
        var matches = new List<FilterMatchResult>();
        foreach (var (_, compiled) in _handlers)
        {
            if (compiled.Matches(document))
            {
                matches.Add(new FilterMatchResult(compiled.HandlerId, compiled.RouteMode));
            }
        }

        matches.Sort(static (a, b) => string.CompareOrdinal(a.HandlerId, b.HandlerId));
        return matches;
    }

    private static CompiledFilterRule CompileRule(ScalarFilterRule rule)
    {
        if (rule.Pointer is null)
        {
            throw new ArgumentException("JSON Pointer cannot be null.", nameof(rule));
        }

        // RFC 6901: non-empty pointer MUST start with '/'. JsonPointer.Net enforces RFC 6901 syntax.
        if (!JsonPointer.TryParse(rule.Pointer, out var parsedPointer))
        {
            throw new ArgumentException($"Invalid RFC 6901 JSON Pointer: '{rule.Pointer}'.", nameof(rule));
        }

        FrozenSet<string>? inSet = null;
        switch (rule.Operator)
        {
            case ScalarFilterOperator.Equals:
            case ScalarFilterOperator.NotEquals:
                break;

            case ScalarFilterOperator.In:
                if (rule.InValues.IsDefault)
                {
                    throw new ArgumentException(
                        $"Filter '{rule.Pointer}' with operator 'In' requires a non-default string array.",
                        nameof(rule));
                }

                var comparer = StringComparer.FromComparison(rule.StringComparison);
                inSet = rule.InValues.ToFrozenSet(comparer);
                break;

            case ScalarFilterOperator.StartsWith:
            case ScalarFilterOperator.EndsWith:
                if (rule.Value.Kind != ScalarKind.String || rule.Value.StringValue is null)
                {
                    throw new ArgumentException(
                        $"Filter '{rule.Pointer}' with operator '{rule.Operator}' requires a string scalar operand.",
                        nameof(rule));
                }

                break;

            default:
                throw new ArgumentOutOfRangeException(
                    nameof(rule),
                    rule.Operator,
                    $"Unsupported scalar filter operator '{rule.Operator}'.");
        }

        return new CompiledFilterRule(
            rule.Pointer,
            parsedPointer,
            rule.Operator,
            rule.Value,
            inSet,
            rule.StringComparison);
    }

    private static ScalarFilterRule ParseJsonRule(string pointer, JsonElement value)
    {
        if (ScalarValue.TryFromJsonElement(value, out var scalar))
        {
            return ScalarFilterRule.Exact(pointer, scalar);
        }

        if (value.ValueKind != JsonValueKind.Object)
        {
            throw new ArgumentException(
                $"Filter value for pointer '{pointer}' must be a JSON scalar or operator object, got '{value.ValueKind}'.");
        }

        ScalarFilterRule? parsed = null;
        foreach (var opProp in value.EnumerateObject())
        {
            if (parsed.HasValue)
            {
                throw new ArgumentException(
                    $"Operator object for pointer '{pointer}' must specify exactly one operator.");
            }

            parsed = opProp.Name switch
            {
                "eq" or "==" => ParseScalarOperand(pointer, opProp.Value, ScalarFilterOperator.Equals),
                "neq" or "!=" => ParseScalarOperand(pointer, opProp.Value, ScalarFilterOperator.NotEquals),
                "in" => ParseInOperand(pointer, opProp.Value),
                "startsWith" or "prefix" => ParseStringOperand(pointer, opProp.Value, ScalarFilterOperator.StartsWith),
                "endsWith" or "suffix" => ParseStringOperand(pointer, opProp.Value, ScalarFilterOperator.EndsWith),
                _ => throw new ArgumentException(
                    $"Unsupported filter operator '{opProp.Name}' for pointer '{pointer}'."),
            };
        }

        return parsed ?? throw new ArgumentException(
            $"Operator object for pointer '{pointer}' cannot be empty.");
    }

    private static ScalarFilterRule ParseScalarOperand(string pointer, JsonElement operand, ScalarFilterOperator op)
    {
        if (!ScalarValue.TryFromJsonElement(operand, out var scalar))
        {
            throw new ArgumentException(
                $"Operator '{op}' for pointer '{pointer}' requires a JSON scalar operand, got '{operand.ValueKind}'.");
        }

        return new ScalarFilterRule(pointer, scalar, op);
    }

    private static ScalarFilterRule ParseStringOperand(string pointer, JsonElement operand, ScalarFilterOperator op)
    {
        if (operand.ValueKind != JsonValueKind.String)
        {
            throw new ArgumentException(
                $"Operator '{op}' for pointer '{pointer}' requires a JSON string operand, got '{operand.ValueKind}'.");
        }

        return op == ScalarFilterOperator.StartsWith
            ? ScalarFilterRule.StartsWith(pointer, operand.GetString()!)
            : ScalarFilterRule.EndsWith(pointer, operand.GetString()!);
    }

    private static ScalarFilterRule ParseInOperand(string pointer, JsonElement operand)
    {
        if (operand.ValueKind != JsonValueKind.Array)
        {
            throw new ArgumentException(
                $"Operator 'in' for pointer '{pointer}' requires a JSON array of strings, got '{operand.ValueKind}'.");
        }

        var items = new List<string>();
        foreach (var element in operand.EnumerateArray())
        {
            if (element.ValueKind != JsonValueKind.String)
            {
                throw new ArgumentException(
                    $"Operator 'in' for pointer '{pointer}' only allows string elements, got '{element.ValueKind}'.");
            }

            items.Add(element.GetString()!);
        }

        return ScalarFilterRule.In(pointer, items);
    }
}
