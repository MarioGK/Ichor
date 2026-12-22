using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text.Json;

namespace Noe.Events.Filtering;

internal readonly struct CompiledPointerNode(int parentIndex, CompiledPointerSegment segment)
{
    public readonly int ParentIndex = parentIndex;
    public readonly CompiledPointerSegment Segment = segment;
}

internal readonly struct BoundFilterRule(int nodeIndex, CompiledFilterRule rule)
{
    public readonly int NodeIndex = nodeIndex;
    public readonly CompiledFilterRule Rule = rule;
}

/// <summary>
/// Deduplicated prefix-DAG builder and zero-allocation evaluator for shared RFC 6901 JSON pointers.
/// </summary>
internal static class CompiledPointerEvaluator
{
    private const int InlineSmallThreshold = 24;
    private const int InlineMediumThreshold = 64;

    internal sealed class Builder
    {
        private readonly Dictionary<NodeKey, int> _indexByKey = new();
        private readonly List<CompiledPointerNode> _nodes = [];

        public int AddPointer(CompiledPointerSegment[] segments)
        {
            var parent = -1;
            for (var i = 0; i < segments.Length; i++)
            {
                var segment = segments[i];
                var key = new NodeKey(parent, segment.Text);
                if (!_indexByKey.TryGetValue(key, out var idx))
                {
                    idx = _nodes.Count;
                    _nodes.Add(new CompiledPointerNode(parent, segment));
                    _indexByKey.Add(key, idx);
                }

                parent = idx;
            }

            return parent;
        }

        public CompiledPointerNode[] ToArray() => _nodes.Count == 0 ? [] : [.. _nodes];
    }

    private readonly struct NodeKey(int parentIndex, string segment) : IEquatable<NodeKey>
    {
        private readonly int _parentIndex = parentIndex;
        private readonly string _segment = segment;

        public bool Equals(NodeKey other) =>
            _parentIndex == other._parentIndex && string.Equals(_segment, other._segment, StringComparison.Ordinal);

        public override bool Equals(object? obj) => obj is NodeKey other && Equals(other);

        public override int GetHashCode() => HashCode.Combine(_parentIndex, StringComparer.Ordinal.GetHashCode(_segment));
    }

    [InlineArray(InlineSmallThreshold)]
    internal struct ElementSlots24
    {
        private JsonElement _first;
    }

    [InlineArray(InlineMediumThreshold)]
    internal struct ElementSlots64
    {
        private JsonElement _first;
    }

    public static bool EvaluateBoundRules(
        in JsonElement document,
        CompiledPointerNode[] nodes,
        BoundFilterRule[] rules)
    {
        var nodeCount = nodes.Length;
        if (nodeCount <= InlineSmallThreshold)
        {
            Span<byte> states = stackalloc byte[nodeCount];
            ElementSlots24 slots = default;
            return EvaluateBoundRulesCore(in document, nodes, states, slots, rules);
        }

        if (nodeCount <= InlineMediumThreshold)
        {
            Span<byte> states = stackalloc byte[nodeCount];
            ElementSlots64 slots = default;
            return EvaluateBoundRulesCore(in document, nodes, states, slots, rules);
        }

        var rentedStates = ArrayPool<byte>.Shared.Rent(nodeCount);
        var rentedValues = ArrayPool<JsonElement>.Shared.Rent(nodeCount);
        try
        {
            var states = rentedStates.AsSpan(0, nodeCount);
            states.Clear();
            return EvaluateBoundRulesCore(in document, nodes, states, rentedValues.AsSpan(0, nodeCount), rules);
        }
        finally
        {
            Array.Clear(rentedValues, 0, nodeCount);
            ArrayPool<JsonElement>.Shared.Return(rentedValues);
            ArrayPool<byte>.Shared.Return(rentedStates);
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    internal static bool EvaluateBoundRulesCore(
        in JsonElement document,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> states,
        Span<JsonElement> values,
        ReadOnlySpan<BoundFilterRule> rules)
    {
        for (var i = 0; i < rules.Length; i++)
        {
            ref readonly var bound = ref rules[i];
            if (bound.NodeIndex < 0)
            {
                if (!bound.Rule.MatchesResolvedElement(in document))
                {
                    return false;
                }

                continue;
            }

            if (!TryResolveNode(in document, nodes, states, values, bound.NodeIndex, out var target)
                || !bound.Rule.MatchesResolvedElement(in target))
            {
                return false;
            }
        }

        return true;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    internal static bool TryResolveNode(
        in JsonElement root,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> states,
        Span<JsonElement> values,
        int index,
        out JsonElement result)
    {
        var state = states[index];
        if (state != 0)
        {
            if (state == 2)
            {
                result = values[index];
                return true;
            }

            result = default;
            return false;
        }

        var parentIndex = nodes[index].ParentIndex;
        if (parentIndex < 0)
        {
            if (nodes[index].Segment.TryStep(in root, out result))
            {
                states[index] = 2;
                values[index] = result;
                return true;
            }

            states[index] = 1;
            return false;
        }

        var parentState = states[parentIndex];
        if (parentState == 2)
        {
            if (nodes[index].Segment.TryStep(in values[parentIndex], out result))
            {
                states[index] = 2;
                values[index] = result;
                return true;
            }

            states[index] = 1;
            return false;
        }

        if (parentState == 1)
        {
            states[index] = 1;
            result = default;
            return false;
        }

        return ResolveSlow(in root, nodes, states, values, index, out result);
    }

    private static bool ResolveSlow(
        in JsonElement root,
        ReadOnlySpan<CompiledPointerNode> nodes,
        Span<byte> states,
        Span<JsonElement> values,
        int targetIndex,
        out JsonElement result)
    {
        Span<int> stackChain = stackalloc int[64];
        int[]? rentedChain = null;
        var chain = stackChain;
        var depth = 0;

        var cur = targetIndex;
        while (cur >= 0 && states[cur] == 0)
        {
            if (depth == chain.Length)
            {
                var next = ArrayPool<int>.Shared.Rent(chain.Length * 2);
                chain[..depth].CopyTo(next);
                if (rentedChain is not null)
                {
                    ArrayPool<int>.Shared.Return(rentedChain);
                }

                rentedChain = next;
                chain = next;
            }

            chain[depth++] = cur;
            cur = nodes[cur].ParentIndex;
        }

        try
        {
            if (cur >= 0 && states[cur] == 1)
            {
                for (var i = 0; i < depth; i++)
                {
                    states[chain[i]] = 1;
                }

                result = default;
                return false;
            }

            var currentElem = cur < 0 ? root : values[cur];
            for (var i = depth - 1; i >= 0; i--)
            {
                var nodeIdx = chain[i];
                if (!nodes[nodeIdx].Segment.TryStep(in currentElem, out var nextElem))
                {
                    for (var j = i; j >= 0; j--)
                    {
                        states[chain[j]] = 1;
                    }

                    result = default;
                    return false;
                }

                states[nodeIdx] = 2;
                values[nodeIdx] = nextElem;
                currentElem = nextElem;
            }

            result = currentElem;
            return true;
        }
        finally
        {
            if (rentedChain is not null)
            {
                ArrayPool<int>.Shared.Return(rentedChain);
            }
        }
    }
}
