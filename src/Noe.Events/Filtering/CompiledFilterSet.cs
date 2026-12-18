using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Text.Json;
using Json.Pointer;

namespace Noe.Events.Filtering;

/// <summary>
/// A single pre-compiled RFC 6901 JSON-Pointer scalar filter rule.
/// Evaluates purely structurally with zero code execution; missing paths always evaluate to <see langword="false"/>.
/// </summary>
public sealed class CompiledFilterRule
{
    private readonly FrozenSet<string>? _inSet;

    internal CompiledFilterRule(
        string rawPointer,
        JsonPointer pointer,
        ScalarFilterOperator @operator,
        ScalarValue value,
        FrozenSet<string>? inSet,
        StringComparison stringComparison)
    {
        RawPointer = rawPointer;
        Pointer = pointer;
        Operator = @operator;
        Value = value;
        _inSet = inSet;
        StringComparison = stringComparison;
    }

    public string RawPointer { get; }

    public JsonPointer Pointer { get; }

    public ScalarFilterOperator Operator { get; }

    public ScalarValue Value { get; }

    public StringComparison StringComparison { get; }

    public bool Matches(JsonElement document)
    {
        var evaluated = Pointer.Evaluate(document);
        if (evaluated is not { } target)
        {
            // Missing paths always fail closed to false.
            return false;
        }

        if (!IsJsonScalar(target.ValueKind))
        {
            // Scalar filters only operate on JSON scalar values (string, number, bool, null).
            return false;
        }

        return Operator switch
        {
            ScalarFilterOperator.Equals => Value.MatchesElement(target, StringComparison),
            ScalarFilterOperator.NotEquals => !Value.MatchesElement(target, StringComparison),
            ScalarFilterOperator.In => target.ValueKind == JsonValueKind.String
                                       && _inSet is not null
                                       && _inSet.Contains(target.GetString()!),
            ScalarFilterOperator.StartsWith => target.ValueKind == JsonValueKind.String
                                               && Value.StringValue is not null
                                               && target.GetString()!.StartsWith(Value.StringValue, StringComparison),
            ScalarFilterOperator.EndsWith => target.ValueKind == JsonValueKind.String
                                             && Value.StringValue is not null
                                             && target.GetString()!.EndsWith(Value.StringValue, StringComparison),
            _ => false,
        };
    }

    private static bool IsJsonScalar(JsonValueKind kind) => kind is
        JsonValueKind.String or
        JsonValueKind.Number or
        JsonValueKind.True or
        JsonValueKind.False or
        JsonValueKind.Null;
}

/// <summary>
/// Immutable, pre-compiled set of up to <see cref="JsonPointerFilterEngine.MaxFiltersPerHandler"/> scalar filters
/// evaluated with all-must-match (logical AND) semantics.
/// </summary>
public sealed class CompiledFilterSet
{
    internal CompiledFilterSet(
        string handlerId,
        EventRouteMode routeMode,
        ImmutableArray<CompiledFilterRule> rules)
    {
        HandlerId = handlerId;
        RouteMode = routeMode;
        Rules = rules;
    }

    public string HandlerId { get; }

    public EventRouteMode RouteMode { get; }

    public ImmutableArray<CompiledFilterRule> Rules { get; }

    public int Count => Rules.Length;

    /// <summary>
    /// Evaluates all compiled filters against <paramref name="document"/> using all-must-match semantics.
    /// </summary>
    public bool Matches(JsonElement document)
    {
        foreach (var rule in Rules)
        {
            if (!rule.Matches(document))
            {
                return false;
            }
        }

        return true;
    }
}
