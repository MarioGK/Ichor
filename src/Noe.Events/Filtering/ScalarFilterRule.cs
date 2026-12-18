using System.Collections.Immutable;
using System.Globalization;
using System.Text.Json;

namespace Noe.Events.Filtering;

/// <summary>
/// Routing decision for a matched event handler per §16.2.
/// </summary>
public enum EventRouteMode
{
    React = 0,
    Context = 1,
    Ignore = 2,
}

/// <summary>
/// JSON scalar kinds supported by <see cref="JsonPointerFilterEngine"/>.
/// </summary>
public enum ScalarKind
{
    Null = 0,
    Boolean = 1,
    Number = 2,
    String = 3,
}

/// <summary>
/// Scalar comparison operators supported by <see cref="ScalarFilterRule"/>.
/// Default value (<see cref="Equals"/>) is exact scalar equality.
/// </summary>
public enum ScalarFilterOperator
{
    Equals = 0,
    NotEquals = 1,
    In = 2,
    StartsWith = 3,
    EndsWith = 4,
}

/// <summary>
/// Immutable JSON scalar value (string, finite number, boolean, or null) for zero-code filter evaluation.
/// </summary>
public readonly struct ScalarValue : IEquatable<ScalarValue>
{
    private ScalarValue(
        ScalarKind kind,
        string? stringValue,
        bool boolValue,
        decimal? decimalValue,
        double doubleValue)
    {
        Kind = kind;
        StringValue = stringValue;
        BoolValue = boolValue;
        DecimalValue = decimalValue;
        DoubleValue = doubleValue;
    }

    public ScalarKind Kind { get; }

    public string? StringValue { get; }

    public bool BoolValue { get; }

    public decimal? DecimalValue { get; }

    public double DoubleValue { get; }

    public static ScalarValue Null { get; } = new(ScalarKind.Null, null, false, null, 0d);

    public static ScalarValue FromString(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        return new ScalarValue(ScalarKind.String, value, false, null, 0d);
    }

    public static ScalarValue FromBoolean(bool value) =>
        new(ScalarKind.Boolean, null, value, null, 0d);

    public static ScalarValue FromInt64(long value) =>
        new(ScalarKind.Number, null, false, value, value);

    public static ScalarValue FromDecimal(decimal value) =>
        new(ScalarKind.Number, null, false, value, (double)value);

    public static ScalarValue FromDouble(double value)
    {
        if (!double.IsFinite(value))
        {
            throw new ArgumentOutOfRangeException(nameof(value), "JSON numbers must be finite.");
        }

        decimal? asDecimal = null;
        if (value is >= (double)decimal.MinValue and <= (double)decimal.MaxValue)
        {
            try
            {
                // Preserve exact decimal representation when parsing the round-trip textual form.
                if (decimal.TryParse(
                        value.ToString("G17", CultureInfo.InvariantCulture),
                        NumberStyles.Float,
                        CultureInfo.InvariantCulture,
                        out var parsed))
                {
                    asDecimal = parsed;
                }
            }
            catch (OverflowException)
            {
                asDecimal = null;
            }
        }

        return new ScalarValue(ScalarKind.Number, null, false, asDecimal, value);
    }

    public static bool TryFromJsonElement(JsonElement element, out ScalarValue value)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Null:
                value = Null;
                return true;
            case JsonValueKind.True:
                value = FromBoolean(true);
                return true;
            case JsonValueKind.False:
                value = FromBoolean(false);
                return true;
            case JsonValueKind.String:
                value = FromString(element.GetString()!);
                return true;
            case JsonValueKind.Number:
                if (element.TryGetDecimal(out var dec))
                {
                    value = FromDecimal(dec);
                    return true;
                }

                if (element.TryGetDouble(out var dbl) && double.IsFinite(dbl))
                {
                    value = new ScalarValue(ScalarKind.Number, null, false, null, dbl);
                    return true;
                }

                value = default;
                return false;
            default:
                value = default;
                return false;
        }
    }

    internal bool MatchesElement(JsonElement element, StringComparison stringComparison)
    {
        return Kind switch
        {
            ScalarKind.Null => element.ValueKind == JsonValueKind.Null,
            ScalarKind.Boolean => (BoolValue && element.ValueKind == JsonValueKind.True)
                                  || (!BoolValue && element.ValueKind == JsonValueKind.False),
            ScalarKind.String => element.ValueKind == JsonValueKind.String
                                 && string.Equals(element.GetString(), StringValue, stringComparison),
            ScalarKind.Number => MatchesNumber(element),
            _ => false,
        };
    }

    private bool MatchesNumber(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.Number)
        {
            return false;
        }

        if (DecimalValue.HasValue && element.TryGetDecimal(out var elemDec))
        {
            return elemDec == DecimalValue.Value;
        }

        return element.TryGetDouble(out var elemDbl)
               && double.IsFinite(elemDbl)
               && elemDbl == DoubleValue;
    }

    public bool Equals(ScalarValue other)
    {
        if (Kind != other.Kind)
        {
            return false;
        }

        return Kind switch
        {
            ScalarKind.Null => true,
            ScalarKind.Boolean => BoolValue == other.BoolValue,
            ScalarKind.String => string.Equals(StringValue, other.StringValue, StringComparison.Ordinal),
            ScalarKind.Number => DecimalValue.HasValue && other.DecimalValue.HasValue
                ? DecimalValue.Value == other.DecimalValue.Value
                : DoubleValue == other.DoubleValue,
            _ => false,
        };
    }

    public override bool Equals(object? obj) => obj is ScalarValue other && Equals(other);

    public override int GetHashCode() => Kind switch
    {
        ScalarKind.Null => HashCode.Combine(Kind),
        ScalarKind.Boolean => HashCode.Combine(Kind, BoolValue),
        ScalarKind.String => HashCode.Combine(Kind, StringValue),
        ScalarKind.Number => DecimalValue.HasValue
            ? HashCode.Combine(Kind, DecimalValue.Value)
            : HashCode.Combine(Kind, DoubleValue),
        _ => 0,
    };

    public static bool operator ==(ScalarValue left, ScalarValue right) => left.Equals(right);

    public static bool operator !=(ScalarValue left, ScalarValue right) => !left.Equals(right);

    public static implicit operator ScalarValue(string value) => FromString(value);

    public static implicit operator ScalarValue(bool value) => FromBoolean(value);

    public static implicit operator ScalarValue(int value) => FromInt64(value);

    public static implicit operator ScalarValue(long value) => FromInt64(value);

    public static implicit operator ScalarValue(decimal value) => FromDecimal(value);

    public static implicit operator ScalarValue(double value) => FromDouble(value);

    public override string ToString() => Kind switch
    {
        ScalarKind.Null => "null",
        ScalarKind.Boolean => BoolValue ? "true" : "false",
        ScalarKind.String => StringValue ?? string.Empty,
        ScalarKind.Number => DecimalValue?.ToString(CultureInfo.InvariantCulture)
                             ?? DoubleValue.ToString("G17", CultureInfo.InvariantCulture),
        _ => string.Empty,
    };
}

/// <summary>
/// Explicit opt-in scalar filter specification for a single RFC 6901 JSON Pointer path.
/// Defaults to exact scalar equality (<see cref="ScalarFilterOperator.Equals"/>) with ordinal comparison.
/// </summary>
public readonly record struct ScalarFilterRule
{
    public ScalarFilterRule(
        string pointer,
        ScalarValue value,
        ScalarFilterOperator @operator = ScalarFilterOperator.Equals,
        ImmutableArray<string> inValues = default,
        StringComparison stringComparison = StringComparison.Ordinal)
    {
        ArgumentNullException.ThrowIfNull(pointer);
        Pointer = pointer;
        Value = value;
        Operator = @operator;
        InValues = inValues;
        StringComparison = stringComparison;
    }

    public string Pointer { get; }

    public ScalarFilterOperator Operator { get; }

    public ScalarValue Value { get; }

    public ImmutableArray<string> InValues { get; }

    public StringComparison StringComparison { get; }

    public static ScalarFilterRule Exact(
        string pointer,
        ScalarValue value,
        StringComparison stringComparison = StringComparison.Ordinal) =>
        new(pointer, value, ScalarFilterOperator.Equals, default, stringComparison);

    public static ScalarFilterRule NotEqual(
        string pointer,
        ScalarValue value,
        StringComparison stringComparison = StringComparison.Ordinal) =>
        new(pointer, value, ScalarFilterOperator.NotEquals, default, stringComparison);

    public static ScalarFilterRule In(
        string pointer,
        IEnumerable<string> values,
        StringComparison stringComparison = StringComparison.Ordinal)
    {
        ArgumentNullException.ThrowIfNull(pointer);
        ArgumentNullException.ThrowIfNull(values);

        var builder = ImmutableArray.CreateBuilder<string>();
        foreach (var item in values)
        {
            if (item is null)
            {
                throw new ArgumentException("The 'in' filter operator does not allow null string entries.", nameof(values));
            }

            builder.Add(item);
        }

        return new ScalarFilterRule(
            pointer,
            ScalarValue.Null,
            ScalarFilterOperator.In,
            builder.ToImmutable(),
            stringComparison);
    }

    public static ScalarFilterRule StartsWith(
        string pointer,
        string prefix,
        StringComparison stringComparison = StringComparison.Ordinal)
    {
        ArgumentNullException.ThrowIfNull(prefix);
        return new ScalarFilterRule(
            pointer,
            ScalarValue.FromString(prefix),
            ScalarFilterOperator.StartsWith,
            default,
            stringComparison);
    }

    public static ScalarFilterRule EndsWith(
        string pointer,
        string suffix,
        StringComparison stringComparison = StringComparison.Ordinal)
    {
        ArgumentNullException.ThrowIfNull(suffix);
        return new ScalarFilterRule(
            pointer,
            ScalarValue.FromString(suffix),
            ScalarFilterOperator.EndsWith,
            default,
            stringComparison);
    }
}
