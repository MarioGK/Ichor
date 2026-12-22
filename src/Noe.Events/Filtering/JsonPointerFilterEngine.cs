using System.Buffers;
using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;
using System.Text.Json;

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
    private readonly Lock _snapshotLock = new();
    private EvaluationSnapshot? _snapshot = EvaluationSnapshot.Empty;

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
        lock (_snapshotLock)
        {
            _handlers[handlerId] = compiled;
            Volatile.Write(ref _snapshot, null);
        }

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
        lock (_snapshotLock)
        {
            _handlers[handlerId] = compiled;
            Volatile.Write(ref _snapshot, null);
        }

        return compiled;
    }

    public bool Unregister(string handlerId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        lock (_snapshotLock)
        {
            var removed = _handlers.TryRemove(handlerId, out _);
            if (removed)
            {
                Volatile.Write(ref _snapshot, null);
            }

            return removed;
        }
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
        var snapshot = Volatile.Read(ref _snapshot) ?? RebuildSnapshot();
        var handlers = snapshot.Handlers;
        if (handlers.Length == 0)
        {
            return [];
        }

        var predicates = snapshot.Predicates;
        var predicateCount = predicates.Length;
        byte[]? rentedPredStates = null;
        var predStates = predicateCount <= 256
            ? stackalloc byte[predicateCount]
            : (rentedPredStates = ArrayPool<byte>.Shared.Rent(predicateCount)).AsSpan(0, predicateCount);
        if (rentedPredStates is not null)
        {
            predStates.Clear();
        }

        try
        {
            var nodes = snapshot.Nodes;
            var nodeCount = nodes.Length;
            if (nodeCount == 0)
            {
                return EvaluateHandlersCore(in document, nodes, Span<byte>.Empty, Span<JsonElement>.Empty, predicates, predStates, handlers);
            }

            if (nodeCount <= 24)
            {
                Span<byte> states = stackalloc byte[nodeCount];
                CompiledPointerEvaluator.ElementSlots24 slots = default;
                return EvaluateHandlersCore(in document, nodes, states, slots, predicates, predStates, handlers);
            }

            if (nodeCount <= 64)
            {
                Span<byte> states = stackalloc byte[nodeCount];
                CompiledPointerEvaluator.ElementSlots64 slots = default;
                return EvaluateHandlersCore(in document, nodes, states, slots, predicates, predStates, handlers);
            }

            var rentedStates = ArrayPool<byte>.Shared.Rent(nodeCount);
            var rentedValues = ArrayPool<JsonElement>.Shared.Rent(nodeCount);
            try
            {
                var states = rentedStates.AsSpan(0, nodeCount);
                states.Clear();
                return EvaluateHandlersCore(in document, nodes, states, rentedValues.AsSpan(0, nodeCount), predicates, predStates, handlers);
            }
            finally
            {
                Array.Clear(rentedValues, 0, nodeCount);
                ArrayPool<JsonElement>.Shared.Return(rentedValues);
                ArrayPool<byte>.Shared.Return(rentedStates);
            }
        }
        finally
        {
            if (rentedPredStates is not null)
            {
                ArrayPool<byte>.Shared.Return(rentedPredStates);
            }
        }
    }

    /// <summary>
    /// Evaluates a caller-selected subset of registered handler IDs against <paramref name="document"/>,
    /// sharing pointer resolution and predicate results across all candidates in the batch.
    /// </summary>
    internal void EvaluateSubset(
        in JsonElement document,
        ReadOnlySpan<string> handlerIds,
        Span<bool> results)
    {
        if (handlerIds.IsEmpty)
        {
            return;
        }

        var snapshot = Volatile.Read(ref _snapshot) ?? RebuildSnapshot();
        var handlers = snapshot.Handlers;
        if (handlers.Length == 0)
        {
            results.Clear();
            return;
        }

        var predicates = snapshot.Predicates;
        var predicateCount = predicates.Length;
        byte[]? rentedPredStates = null;
        var predStates = predicateCount <= 256
            ? stackalloc byte[predicateCount]
            : (rentedPredStates = ArrayPool<byte>.Shared.Rent(predicateCount)).AsSpan(0, predicateCount);
        if (rentedPredStates is not null)
        {
            predStates.Clear();
        }

        try
        {
            var nodes = snapshot.Nodes;
            var nodeCount = nodes.Length;
            if (nodeCount == 0)
            {
                EvaluateSubsetCore(in document, nodes, Span<byte>.Empty, Span<JsonElement>.Empty, predicates, predStates, handlers, snapshot.HandlerIndexById, handlerIds, results);
                return;
            }

            if (nodeCount <= 24)
            {
                Span<byte> states = stackalloc byte[nodeCount];
                CompiledPointerEvaluator.ElementSlots24 slots = default;
                EvaluateSubsetCore(in document, nodes, states, slots, predicates, predStates, handlers, snapshot.HandlerIndexById, handlerIds, results);
                return;
            }

            if (nodeCount <= 64)
            {
                Span<byte> states = stackalloc byte[nodeCount];
                CompiledPointerEvaluator.ElementSlots64 slots = default;
                EvaluateSubsetCore(in document, nodes, states, slots, predicates, predStates, handlers, snapshot.HandlerIndexById, handlerIds, results);
                return;
            }

            var rentedStates = ArrayPool<byte>.Shared.Rent(nodeCount);
            var rentedValues = ArrayPool<JsonElement>.Shared.Rent(nodeCount);
            try
            {
                var states = rentedStates.AsSpan(0, nodeCount);
                states.Clear();
                EvaluateSubsetCore(in document, nodes, states, rentedValues.AsSpan(0, nodeCount), predicates, predStates, handlers, snapshot.HandlerIndexById, handlerIds, results);
            }
            finally
            {
                Array.Clear(rentedValues, 0, nodeCount);
                ArrayPool<JsonElement>.Shared.Return(rentedValues);
                ArrayPool<byte>.Shared.Return(rentedStates);
            }
        }
        finally
        {
            if (rentedPredStates is not null)
            {
                ArrayPool<byte>.Shared.Return(rentedPredStates);
            }
        }
    }

    private static IReadOnlyList<FilterMatchResult> EvaluateHandlersCore(
        in JsonElement document,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> nodeStates,
        Span<JsonElement> nodeValues,
        ReadOnlySpan<BoundFilterRule> predicates,
        Span<byte> predStates,
        HandlerPlan[] handlers)
    {
        List<FilterMatchResult>? matches = null;
        for (var i = 0; i < handlers.Length; i++)
        {
            ref readonly var handler = ref handlers[i];
            if (EvaluateHandlerPlan(in document, nodes, nodeStates, nodeValues, predicates, predStates, handler.PredicateIndices))
            {
                (matches ??= new List<FilterMatchResult>(Math.Min(handlers.Length, 8)))
                    .Add(new FilterMatchResult(handler.HandlerId, handler.RouteMode));
            }
        }

        return (IReadOnlyList<FilterMatchResult>?)matches ?? [];
    }

    private static void EvaluateSubsetCore(
        in JsonElement document,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> nodeStates,
        Span<JsonElement> nodeValues,
        ReadOnlySpan<BoundFilterRule> predicates,
        Span<byte> predStates,
        HandlerPlan[] handlers,
        FrozenDictionary<string, int> handlerIndexById,
        ReadOnlySpan<string> handlerIds,
        Span<bool> results)
    {
        for (var i = 0; i < handlerIds.Length; i++)
        {
            if (!handlerIndexById.TryGetValue(handlerIds[i], out var planIndex))
            {
                results[i] = false;
                continue;
            }

            results[i] = EvaluateHandlerPlan(in document, nodes, nodeStates, nodeValues, predicates, predStates, handlers[planIndex].PredicateIndices);
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool EvaluateHandlerPlan(
        in JsonElement document,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> nodeStates,
        Span<JsonElement> nodeValues,
        ReadOnlySpan<BoundFilterRule> predicates,
        Span<byte> predStates,
        int[] indices)
    {
        for (var j = 0; j < indices.Length; j++)
        {
            var predIdx = indices[j];
            var state = predStates[predIdx];
            if (state == 2)
            {
                continue;
            }

            if (state == 1)
            {
                return false;
            }

            ref readonly var pred = ref predicates[predIdx];
            bool predMatch;
            if (pred.NodeIndex < 0)
            {
                predMatch = pred.Rule.MatchesResolvedElement(in document);
            }
            else
            {
                predMatch = CompiledPointerEvaluator.TryResolveNode(
                                in document,
                                nodes,
                                nodeStates,
                                nodeValues,
                                pred.NodeIndex,
                                out var target)
                            && pred.Rule.MatchesResolvedElement(in target);
            }

            predStates[predIdx] = predMatch ? (byte)2 : (byte)1;
            if (!predMatch)
            {
                return false;
            }
        }

        return true;
    }

    private EvaluationSnapshot RebuildSnapshot()
    {
        lock (_snapshotLock)
        {
            if (_snapshot is { } existing)
            {
                return existing;
            }

            if (_handlers.IsEmpty)
            {
                Volatile.Write(ref _snapshot, EvaluationSnapshot.Empty);
                return EvaluationSnapshot.Empty;
            }

            var sets = new List<CompiledFilterSet>(_handlers.Count);
            foreach (var pair in _handlers)
            {
                sets.Add(pair.Value);
            }

            sets.Sort(static (a, b) => string.CompareOrdinal(a.HandlerId, b.HandlerId));

            var nodeBuilder = new CompiledPointerEvaluator.Builder();
            var predicateIndexByKey = new Dictionary<PredicateKey, int>();
            var predicates = new List<BoundFilterRule>();
            var plans = new HandlerPlan[sets.Count];
            var indexById = new Dictionary<string, int>(sets.Count, StringComparer.Ordinal);

            for (var i = 0; i < sets.Count; i++)
            {
                var set = sets[i];
                var rules = set.Rules;
                var indices = rules.Length == 0 ? [] : new int[rules.Length];
                for (var j = 0; j < rules.Length; j++)
                {
                    var rule = rules[j];
                    var nodeIndex = nodeBuilder.AddPointer(rule.Segments);
                    var key = new PredicateKey(nodeIndex, rule);
                    if (!predicateIndexByKey.TryGetValue(key, out var predIdx))
                    {
                        predIdx = predicates.Count;
                        predicates.Add(new BoundFilterRule(nodeIndex, rule));
                        predicateIndexByKey.Add(key, predIdx);
                    }

                    indices[j] = predIdx;
                }

                plans[i] = new HandlerPlan(set.HandlerId, set.RouteMode, indices);
                indexById[set.HandlerId] = i;
            }

            var built = new EvaluationSnapshot(
                nodeBuilder.ToArray(),
                [.. predicates],
                plans,
                indexById.ToFrozenDictionary(StringComparer.Ordinal));
            Volatile.Write(ref _snapshot, built);
            return built;
        }
    }

    private readonly struct PredicateKey(int nodeIndex, CompiledFilterRule rule) : IEquatable<PredicateKey>
    {
        private readonly int _nodeIndex = nodeIndex;
        private readonly CompiledFilterRule _rule = rule;

        public bool Equals(PredicateKey other) =>
            _nodeIndex == other._nodeIndex && _rule.HasEquivalentOperand(other._rule);

        public override bool Equals(object? obj) => obj is PredicateKey other && Equals(other);

        public override int GetHashCode() => HashCode.Combine(_nodeIndex, _rule.GetOperandHashCode());
    }

    private readonly struct HandlerPlan(string handlerId, EventRouteMode routeMode, int[] predicateIndices)
    {
        public readonly string HandlerId = handlerId;
        public readonly EventRouteMode RouteMode = routeMode;
        public readonly int[] PredicateIndices = predicateIndices;
    }

    private sealed class EvaluationSnapshot(
        CompiledPointerNode[] nodes,
        BoundFilterRule[] predicates,
        HandlerPlan[] handlers,
        FrozenDictionary<string, int> handlerIndexById)
    {
        public static readonly EvaluationSnapshot Empty = new([], [], [], FrozenDictionary<string, int>.Empty);

        public readonly CompiledPointerNode[] Nodes = nodes;
        public readonly BoundFilterRule[] Predicates = predicates;
        public readonly HandlerPlan[] Handlers = handlers;
        public readonly FrozenDictionary<string, int> HandlerIndexById = handlerIndexById;
    }

    private static CompiledFilterRule CompileRule(ScalarFilterRule rule)
    {
        if (rule.Pointer is null)
        {
            throw new ArgumentException("JSON Pointer cannot be null.", nameof(rule));
        }

        // RFC 6901: non-empty pointer MUST start with '/' and every '~' must be followed by '0' or '1'.
        if (!CompiledPointerSegment.TryParseRfc6901Segments(rule.Pointer, out var compiledSegments))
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
            compiledSegments,
            rule.Operator,
            rule.Value,
            inSet,
            rule.StringComparison);
    }

    internal static ScalarFilterRule ParseJsonRule(string pointer, JsonElement value)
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
