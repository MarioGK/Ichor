using System.Collections.Frozen;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Json.Pointer;

namespace Noe.Events.Filtering;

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
    private object? _pointer;

    internal CompiledFilterRule(
        string rawPointer,
        CompiledPointerSegment[] segments,
        ScalarFilterOperator @operator,
        ScalarValue value,
        FrozenSet<string>? inSet,
        StringComparison stringComparison)
    {
        RawPointer = rawPointer;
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

    public JsonPointer Pointer => GetOrCreatePointer();

    private JsonPointer GetOrCreatePointer()
    {
        var cached = Volatile.Read(ref _pointer);
        if (cached is not null)
        {
            return (JsonPointer)cached;
        }

        object parsed = JsonPointer.Parse(RawPointer);
        var published = Interlocked.CompareExchange(ref _pointer, parsed, null) ?? parsed;
        return (JsonPointer)published;
    }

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

        if (_utf8Value is not null)
        {
            if (StringComparison == StringComparison.Ordinal)
            {
                if (TryGetRawInnerUtf8(in target, out var inner, out var hasEscape))
                {
                    if (!hasEscape)
                    {
                        // _utf8Value is strictly valid UTF-8, so byte equality proves inner is valid UTF-8.
                        if (inner.SequenceEqual(_utf8Value))
                        {
                            return true;
                        }

                        if (System.Text.Unicode.Utf8.IsValid(inner))
                        {
                            return false;
                        }
                    }
                    else if (System.Text.Unicode.Utf8.IsValid(inner))
                    {
                        return target.ValueEquals(_utf8Value);
                    }
                }

                return string.Equals(target.GetString(), Value.StringValue, StringComparison);
            }

            if (StringComparison == StringComparison.OrdinalIgnoreCase
                && _isAsciiValue
                && TryGetRawInnerUtf8(in target, out var ciInner, out var ciHasEscape)
                && !ciHasEscape)
            {
                // _utf8Value is strictly ASCII, so an ASCII case-insensitive match proves ciInner is valid ASCII/UTF-8.
                if (ciInner.Length == _utf8Value.Length && Ascii.EqualsIgnoreCase(ciInner, _utf8Value))
                {
                    return true;
                }

                if (System.Text.Unicode.Utf8.IsValid(ciInner))
                {
                    return false;
                }

                return string.Equals(target.GetString(), Value.StringValue, StringComparison);
            }
        }

        if (TryGetUnescapedUtf8String(in target, out var validInner) && validInner.Length <= StackCharThreshold)
        {
            Span<char> chars = stackalloc char[StackCharThreshold];
            var written = Encoding.UTF8.GetChars(validInner, chars);
            return chars[..written].Equals(Value.StringValue.AsSpan(), StringComparison);
        }

        return string.Equals(target.GetString(), Value.StringValue, StringComparison);
    }

    private bool MatchesIn(in JsonElement target)
    {
        if (target.ValueKind != JsonValueKind.String || _inSet is null || _inSet.Count == 0)
        {
            return false;
        }

        if (_utf8InValues is { } utf8Items && TryGetRawInnerUtf8(in target, out var inner, out var hasEscape))
        {
            if (StringComparison == StringComparison.Ordinal)
            {
                if (!hasEscape)
                {
                    for (var i = 0; i < utf8Items.Length; i++)
                    {
                        if (inner.SequenceEqual(utf8Items[i]))
                        {
                            return true;
                        }
                    }

                    if (System.Text.Unicode.Utf8.IsValid(inner))
                    {
                        return false;
                    }

                    return _inSet.Contains(target.GetString()!);
                }

                if (System.Text.Unicode.Utf8.IsValid(inner))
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

                return _inSet.Contains(target.GetString()!);
            }

            if (StringComparison == StringComparison.OrdinalIgnoreCase && _inValuesAllAscii && !hasEscape)
            {
                for (var i = 0; i < utf8Items.Length; i++)
                {
                    var candidate = utf8Items[i];
                    if (inner.Length == candidate.Length && Ascii.EqualsIgnoreCase(inner, candidate))
                    {
                        return true;
                    }
                }

                if (System.Text.Unicode.Utf8.IsValid(inner))
                {
                    return false;
                }

                return _inSet.Contains(target.GetString()!);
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
    private static bool TryGetRawInnerUtf8(in JsonElement target, out ReadOnlySpan<byte> inner, out bool hasEscape)
    {
        var raw = JsonMarshal.GetRawUtf8Value(target);
        if (raw.Length >= 2 && raw[0] == (byte)'"' && raw[^1] == (byte)'"')
        {
            inner = raw.Slice(1, raw.Length - 2);
            hasEscape = inner.IndexOf((byte)'\\') >= 0;
            return true;
        }

        inner = default;
        hasEscape = false;
        return false;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool TryGetUnescapedUtf8String(in JsonElement target, out ReadOnlySpan<byte> utf8)
    {
        if (TryGetRawInnerUtf8(in target, out var inner, out var hasEscape)
            && !hasEscape
            && System.Text.Unicode.Utf8.IsValid(inner))
        {
            utf8 = inner;
            return true;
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
