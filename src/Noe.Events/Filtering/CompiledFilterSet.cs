using System.Collections.Immutable;
using System.Text.Json;

namespace Noe.Events.Filtering;

/// <summary>
/// Immutable, pre-compiled set of up to <see cref="JsonPointerFilterEngine.MaxFiltersPerHandler"/> scalar filters
/// evaluated with all-must-match (logical AND) semantics.
/// </summary>
public sealed class CompiledFilterSet
{
    private readonly CompiledPointerNode[]? _sharedNodes;
    private readonly BoundFilterRule[]? _boundRules;

    internal CompiledFilterSet(
        string handlerId,
        EventRouteMode routeMode,
        ImmutableArray<CompiledFilterRule> rules)
    {
        HandlerId = handlerId;
        RouteMode = routeMode;
        Rules = rules;

        if (rules.Length > 1)
        {
            var totalSegments = 0;
            var builder = new CompiledPointerEvaluator.Builder();
            var bound = new BoundFilterRule[rules.Length];
            for (var i = 0; i < rules.Length; i++)
            {
                var rule = rules[i];
                totalSegments += rule.Segments.Length;
                var nodeIndex = builder.AddPointer(rule.Segments);
                bound[i] = new BoundFilterRule(nodeIndex, rule);
            }

            var nodes = builder.ToArray();
            // Only activate the shared prefix cache when at least one prefix or pointer is shared.
            if (nodes.Length < totalSegments)
            {
                _sharedNodes = nodes;
                _boundRules = bound;
            }
        }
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
        if (_sharedNodes is not null && _boundRules is not null)
        {
            return CompiledPointerEvaluator.EvaluateBoundRules(in document, _sharedNodes, _boundRules);
        }

        var rules = Rules;
        for (var i = 0; i < rules.Length; i++)
        {
            if (!rules[i].Matches(document))
            {
                return false;
            }
        }

        return true;
    }
}
