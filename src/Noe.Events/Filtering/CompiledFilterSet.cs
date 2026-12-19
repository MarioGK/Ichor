using System.Buffers;
using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Json.Pointer;

namespace Noe.Events.Filtering;

/// <summary>
/// Pre-compiled RFC 6901 segment holding both its UTF-8 bytes (for zero-alloc <see cref="JsonElement.TryGetProperty(ReadOnlySpan{byte}, out JsonElement)"/>)
/// and pre-parsed non-negative RFC 6901 array index (when valid).
/// </summary>
internal readonly struct CompiledPointerSegment
{
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public readonly string Text;
    public readonly byte[]? Utf8Bytes;
    public readonly int ArrayIndex;

    public CompiledPointerSegment(string text)
    {
        Text = text;
        Utf8Bytes = TryEncodeStrictUtf8(text);
        ArrayIndex = TryParseRfc6901ArrayIndex(text);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool TryStep(in JsonElement current, out JsonElement next)
    {
        var kind = current.ValueKind;
        if (kind == JsonValueKind.Object)
        {
            if (Utf8Bytes is not null)
            {
                return current.TryGetProperty(Utf8Bytes, out next);
            }

            // A segment containing an unpaired UTF-16 surrogate cannot match any valid JSON property name.
            next = default;
            return false;
        }

        if (kind == JsonValueKind.Array)
        {
            var index = ArrayIndex;
            if (index >= 0 && (uint)index < (uint)current.GetArrayLength())
            {
                next = current[index];
                return true;
            }
        }

        next = default;
        return false;
    }

    internal static byte[]? TryEncodeStrictUtf8(string value)
    {
        if (value.Length == 0)
        {
            return [];
        }

        try
        {
            return StrictUtf8.GetBytes(value);
        }
        catch (EncoderFallbackException)
        {
            return null;
        }
    }

    internal static bool TryParseRfc6901Segments(string rawPointer, out CompiledPointerSegment[] segments)
    {
        if (rawPointer.Length == 0)
        {
            segments = [];
            return true;
        }

        if (rawPointer[0] != '/')
        {
            segments = [];
            return false;
        }

        var segmentCount = 0;
        for (var i = 0; i < rawPointer.Length; i++)
        {
            if (rawPointer[i] == '/')
            {
                segmentCount++;
            }
        }

        var result = new CompiledPointerSegment[segmentCount];
        var segIndex = 0;
        var pos = 1;
        while (segIndex < segmentCount)
        {
            var nextSlash = rawPointer.IndexOf('/', pos);
            var end = nextSlash < 0 ? rawPointer.Length : nextSlash;
            var slice = rawPointer.AsSpan(pos, end - pos);

            if (!TryUnescapeSegment(slice, out var decoded))
            {
                segments = [];
                return false;
            }

            result[segIndex++] = new CompiledPointerSegment(decoded);
            pos = end + 1;
        }

        segments = result;
        return true;
    }

    private static bool TryUnescapeSegment(ReadOnlySpan<char> rawSegment, out string decoded)
    {
        var firstTilde = rawSegment.IndexOf('~');
        if (firstTilde < 0)
        {
            decoded = rawSegment.Length == 0 ? string.Empty : rawSegment.ToString();
            return true;
        }

        char[]? rented = null;
        var buffer = rawSegment.Length <= 256
            ? stackalloc char[256]
            : (rented = ArrayPool<char>.Shared.Rent(rawSegment.Length)).AsSpan(0, rawSegment.Length);
        try
        {
            var write = 0;
            for (var i = 0; i < rawSegment.Length; i++)
            {
                var ch = rawSegment[i];
                if (ch == '~')
                {
                    if (i + 1 >= rawSegment.Length)
                    {
                        decoded = string.Empty;
                        return false;
                    }

                    var next = rawSegment[++i];
                    if (next == '0')
                    {
                        buffer[write++] = '~';
                    }
                    else if (next == '1')
                    {
                        buffer[write++] = '/';
                    }
                    else
                    {
                        decoded = string.Empty;
                        return false;
                    }
                }
                else
                {
                    buffer[write++] = ch;
                }
            }

            decoded = new string(buffer[..write]);
            return true;
        }
        finally
        {
            if (rented is not null)
            {
                ArrayPool<char>.Shared.Return(rented);
            }
        }
    }

    /// <summary>
    /// Parses an RFC 6901 array-index token: <c>"0"</c> or <c>[1-9][0-9]*</c> fitting in <see cref="int"/>.
    /// Rejects leading zeros (<c>"00"</c>, <c>"01"</c>), signs, whitespace, and <c>"-"</c>.
    /// </summary>
    internal static int TryParseRfc6901ArrayIndex(ReadOnlySpan<char> token)
    {
        if (token.Length == 0)
        {
            return -1;
        }

        if (token.Length == 1)
        {
            var d = token[0] - '0';
            return (uint)d <= 9u ? d : -1;
        }

        var first = token[0] - '0';
        if (first < 1 || first > 9)
        {
            return -1;
        }

        long value = first;
        for (var i = 1; i < token.Length; i++)
        {
            var d = token[i] - '0';
            if ((uint)d > 9u)
            {
                return -1;
            }

            value = (value * 10) + d;
            if (value > int.MaxValue)
            {
                return -1;
            }
        }

        return (int)value;
    }
}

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

/// <summary>
/// A single pre-compiled RFC 6901 JSON-Pointer scalar filter rule.
/// Evaluates purely structurally with zero code execution; missing paths always evaluate to <see langword="false"/>.
/// </summary>
public sealed class CompiledFilterRule
{
    private const int StackCharThreshold = 256;
    private const int SmallInSetUtf8Limit = 8;

    private readonly CompiledPointerSegment[] _segments;
    private readonly FrozenSet<string>? _inSet;
    private readonly bool _hasInCharSpanLookup;
    private readonly byte[][]? _utf8InValues;
    private readonly bool _inValuesAllAscii;
    private readonly byte[]? _utf8Value;
    private readonly bool _isAsciiValue;
    private readonly bool _hasInt64Value;
    private readonly long _int64Value;

    internal CompiledFilterRule(
        string rawPointer,
        JsonPointer pointer,
        CompiledPointerSegment[] segments,
        ScalarFilterOperator @operator,
        ScalarValue value,
        FrozenSet<string>? inSet,
        StringComparison stringComparison)
    {
        RawPointer = rawPointer;
        Pointer = pointer;
        _segments = segments;
        Operator = @operator;
        Value = value;
        _inSet = inSet;
        StringComparison = stringComparison;

        if (value.Kind == ScalarKind.String && value.StringValue is { } strVal)
        {
            _utf8Value = CompiledPointerSegment.TryEncodeStrictUtf8(strVal);
            _isAsciiValue = _utf8Value is not null && Ascii.IsValid(_utf8Value);
        }
        else if (value.Kind == ScalarKind.Number
                 && value.DecimalValue is { } dec
                 && decimal.IsInteger(dec)
                 && dec is >= long.MinValue and <= long.MaxValue)
        {
            _hasInt64Value = true;
            _int64Value = (long)dec;
        }

        if (inSet is not null)
        {
            _hasInCharSpanLookup = inSet.TryGetAlternateLookup<ReadOnlySpan<char>>(out _);
            if (inSet.Count is > 0 and <= SmallInSetUtf8Limit)
            {
                var utf8Items = new byte[inSet.Count][];
                var allValidUtf8 = true;
                var allAscii = true;
                var idx = 0;
                foreach (var item in inSet)
                {
                    var encoded = CompiledPointerSegment.TryEncodeStrictUtf8(item);
                    if (encoded is null)
                    {
                        allValidUtf8 = false;
                        break;
                    }

                    if (allAscii && !Ascii.IsValid(encoded))
                    {
                        allAscii = false;
                    }

                    utf8Items[idx++] = encoded;
                }

                if (allValidUtf8)
                {
                    _utf8InValues = utf8Items;
                    _inValuesAllAscii = allAscii;
                }
            }
        }
    }

    public string RawPointer { get; }

    public JsonPointer Pointer { get; }

    public ScalarFilterOperator Operator { get; }

    public ScalarValue Value { get; }

    public StringComparison StringComparison { get; }

    internal CompiledPointerSegment[] Segments => _segments;

    /// <summary>
    /// Evaluates the compiled RFC 6901 pointer using last-wins object lookup (matching JS <c>JSON.parse</c>).
    /// </summary>
    internal bool TryEvaluate(in JsonElement root, out JsonElement value)
    {
        var current = root;
        var segments = _segments;
        for (var i = 0; i < segments.Length; i++)
        {
            if (!segments[i].TryStep(in current, out current))
            {
                value = default;
                return false;
            }
        }

        value = current;
        return true;
    }

    internal bool HasEquivalentOperand(CompiledFilterRule other)
    {
        if (Operator != other.Operator || StringComparison != other.StringComparison)
        {
            return false;
        }

        if (Operator == ScalarFilterOperator.In)
        {
            if (_inSet is null || other._inSet is null)
            {
                return _inSet is null && other._inSet is null;
            }

            return _inSet.Count == other._inSet.Count && _inSet.SetEquals(other._inSet);
        }

        if (Value.Kind != other.Value.Kind)
        {
            return false;
        }

        return Value.Kind switch
        {
            ScalarKind.Null => true,
            ScalarKind.Boolean => Value.BoolValue == other.Value.BoolValue,
            ScalarKind.String => string.Equals(Value.StringValue, other.Value.StringValue, StringComparison.Ordinal),
            ScalarKind.Number => Value.DecimalValue == other.Value.DecimalValue
                                 && BitConverter.DoubleToInt64Bits(Value.DoubleValue) == BitConverter.DoubleToInt64Bits(other.Value.DoubleValue),
            _ => false,
        };
    }

    internal int GetOperandHashCode()
    {
        if (Operator == ScalarFilterOperator.In)
        {
            var acc = 0;
            if (_inSet is not null)
            {
                var comparer = _inSet.Comparer;
                foreach (var item in _inSet)
                {
                    acc ^= comparer.GetHashCode(item);
                }
            }

            return HashCode.Combine(Operator, StringComparison, _inSet?.Count ?? -1, acc);
        }

        return HashCode.Combine(Operator, StringComparison, Value.GetHashCode());
    }

    public bool Matches(JsonElement document)
    {
        var current = document;
        var segments = _segments;
        for (var i = 0; i < segments.Length; i++)
        {
            if (!segments[i].TryStep(in current, out current))
            {
                // Missing paths always fail closed to false.
                return false;
            }
        }

        return MatchesResolvedElement(in current);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    internal bool MatchesResolvedElement(in JsonElement target)
    {
        if (!IsJsonScalar(target.ValueKind))
        {
            // Scalar filters only operate on JSON scalar values (string, number, bool, null).
            return false;
        }

        return Operator switch
        {
            ScalarFilterOperator.Equals => MatchesScalar(in target),
            ScalarFilterOperator.NotEquals => !MatchesScalar(in target),
            ScalarFilterOperator.In => MatchesIn(in target),
            ScalarFilterOperator.StartsWith => MatchesStartsWith(in target),
            ScalarFilterOperator.EndsWith => MatchesEndsWith(in target),
            _ => false,
        };
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private bool MatchesScalar(in JsonElement target)
    {
        return Value.Kind switch
        {
            ScalarKind.Null => target.ValueKind == JsonValueKind.Null,
            ScalarKind.Boolean => (Value.BoolValue && target.ValueKind == JsonValueKind.True)
                                  || (!Value.BoolValue && target.ValueKind == JsonValueKind.False),
            ScalarKind.String => MatchesStringEquals(in target),
            ScalarKind.Number => MatchesNumber(in target),
            _ => false,
        };
    }

    private bool MatchesNumber(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.Number)
        {
            return false;
        }

        if (_hasInt64Value && target.TryGetInt64(out var elemLong))
        {
            return elemLong == _int64Value;
        }

        if (Value.DecimalValue.HasValue && target.TryGetDecimal(out var elemDec))
        {
            return elemDec == Value.DecimalValue.Value;
        }

        return target.TryGetDouble(out var elemDbl)
               && double.IsFinite(elemDbl)
               && elemDbl == Value.DoubleValue;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private bool MatchesStringEquals(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        if (StringComparison == StringComparison.Ordinal
            && _utf8Value is not null
            && System.Text.Unicode.Utf8.IsValid(JsonMarshal.GetRawUtf8Value(target)))
        {
            return target.ValueEquals(_utf8Value);
        }

        if (TryGetUnescapedUtf8String(in target, out var inner))
        {
            if (StringComparison == StringComparison.OrdinalIgnoreCase && _utf8Value is not null && _isAsciiValue)
            {
                return inner.Length == _utf8Value.Length && Ascii.EqualsIgnoreCase(inner, _utf8Value);
            }

            if (inner.Length <= StackCharThreshold)
            {
                Span<char> chars = stackalloc char[StackCharThreshold];
                var written = Encoding.UTF8.GetChars(inner, chars);
                return chars[..written].Equals(Value.StringValue.AsSpan(), StringComparison);
            }
        }

        return string.Equals(target.GetString(), Value.StringValue, StringComparison);
    }

    private bool MatchesIn(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.String || _inSet is null || _inSet.Count == 0)
        {
            return false;
        }

        if (_utf8InValues is { } utf8Items)
        {
            if (StringComparison == StringComparison.Ordinal)
            {
                if (TryGetUnescapedUtf8String(in target, out var inner))
                {
                    for (var i = 0; i < utf8Items.Length; i++)
                    {
                        if (inner.SequenceEqual(utf8Items[i]))
                        {
                            return true;
                        }
                    }

                    return false;
                }

                if (System.Text.Unicode.Utf8.IsValid(JsonMarshal.GetRawUtf8Value(target)))
                {
                    for (var i = 0; i < utf8Items.Length; i++)
                    {
                        if (target.ValueEquals(utf8Items[i]))
                        {
                            return true;
                        }
                    }

                    return false;
                }
            }

            if (StringComparison == StringComparison.OrdinalIgnoreCase
                && _inValuesAllAscii
                && TryGetUnescapedUtf8String(in target, out var asciiInner))
            {
                for (var i = 0; i < utf8Items.Length; i++)
                {
                    var candidate = utf8Items[i];
                    if (asciiInner.Length == candidate.Length && Ascii.EqualsIgnoreCase(asciiInner, candidate))
                    {
                        return true;
                    }
                }

                return false;
            }
        }

        if (_hasInCharSpanLookup
            && TryGetUnescapedUtf8String(in target, out var rawInner)
            && rawInner.Length <= StackCharThreshold)
        {
            Span<char> chars = stackalloc char[StackCharThreshold];
            var written = Encoding.UTF8.GetChars(rawInner, chars);
            return _inSet.GetAlternateLookup<ReadOnlySpan<char>>().Contains(chars[..written]);
        }

        return _inSet.Contains(target.GetString()!);
    }

    private bool MatchesStartsWith(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.String || Value.StringValue is not { } prefix)
        {
            return false;
        }

        if (prefix.Length == 0)
        {
            return true;
        }

        if (TryGetUnescapedUtf8String(in target, out var inner))
        {
            if (StringComparison == StringComparison.Ordinal && _utf8Value is not null)
            {
                return inner.StartsWith(_utf8Value);
            }

            if (StringComparison == StringComparison.OrdinalIgnoreCase && _utf8Value is not null && _isAsciiValue)
            {
                return inner.Length >= _utf8Value.Length && Ascii.EqualsIgnoreCase(inner[.._utf8Value.Length], _utf8Value);
            }

            if (inner.Length <= StackCharThreshold)
            {
                Span<char> chars = stackalloc char[StackCharThreshold];
                var written = Encoding.UTF8.GetChars(inner, chars);
                return chars[..written].StartsWith(prefix.AsSpan(), StringComparison);
            }
        }

        return target.GetString()!.StartsWith(prefix, StringComparison);
    }

    private bool MatchesEndsWith(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.String || Value.StringValue is not { } suffix)
        {
            return false;
        }

        if (suffix.Length == 0)
        {
            return true;
        }

        if (TryGetUnescapedUtf8String(in target, out var inner))
        {
            if (StringComparison == StringComparison.Ordinal && _utf8Value is not null)
            {
                return inner.EndsWith(_utf8Value);
            }

            if (StringComparison == StringComparison.OrdinalIgnoreCase && _utf8Value is not null && _isAsciiValue)
            {
                return inner.Length >= _utf8Value.Length && Ascii.EqualsIgnoreCase(inner[^_utf8Value.Length..], _utf8Value);
            }

            if (inner.Length <= StackCharThreshold)
            {
                Span<char> chars = stackalloc char[StackCharThreshold];
                var written = Encoding.UTF8.GetChars(inner, chars);
                return chars[..written].EndsWith(suffix.AsSpan(), StringComparison);
            }
        }

        return target.GetString()!.EndsWith(suffix, StringComparison);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool TryGetUnescapedUtf8String(in JsonElement target, out ReadOnlySpan<byte> utf8)
    {
        var raw = JsonMarshal.GetRawUtf8Value(target);
        if (raw.Length >= 2 && raw[0] == (byte)'"' && raw[^1] == (byte)'"')
        {
            var inner = raw.Slice(1, raw.Length - 2);
            if (inner.IndexOf((byte)'\\') < 0 && System.Text.Unicode.Utf8.IsValid(inner))
            {
                utf8 = inner;
                return true;
            }
        }

        utf8 = default;
        return false;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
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
