using System.Globalization;
using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

internal interface IVersion<T> : ISpanParsable<T> where T : struct, IVersion<T>
{
    long Value { get; }
    static abstract T FromValue(long value);
}

[JsonConverter(typeof(VersionConverter<AuthorityTerm>))]
public readonly record struct AuthorityTerm : IComparable<AuthorityTerm>, IVersion<AuthorityTerm>
{
    public AuthorityTerm(long value)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(value);
        Value = value;
    }

    public long Value { get; }
    static AuthorityTerm IVersion<AuthorityTerm>.FromValue(long value) => new(value);
    public static AuthorityTerm New() => new(1);
    public AuthorityTerm Next() => new(checked(Value + 1));
    public int CompareTo(AuthorityTerm other) => Value.CompareTo(other.Value);
    public override string ToString() => Value.ToString(CultureInfo.InvariantCulture);

    public static bool operator <(AuthorityTerm left, AuthorityTerm right) => left.Value < right.Value;
    public static bool operator >(AuthorityTerm left, AuthorityTerm right) => left.Value > right.Value;
    public static bool operator <=(AuthorityTerm left, AuthorityTerm right) => left.Value <= right.Value;
    public static bool operator >=(AuthorityTerm left, AuthorityTerm right) => left.Value >= right.Value;

    public static AuthorityTerm Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid AuthorityTerm.");

    public static AuthorityTerm Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid AuthorityTerm.");

    public static bool TryParse(string? s, IFormatProvider? provider, out AuthorityTerm result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out AuthorityTerm result) => TryParse(s, out result);
    public static bool TryParse(string? s, out AuthorityTerm result) => TryParse(s.AsSpan(), out result);

    public static bool TryParse(ReadOnlySpan<char> s, out AuthorityTerm result)
    {
        result = default;
        if (s.ContainsAnyExceptInRange('0', '9') ||
            !long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var value))
            return false;
        result = new(value);
        return true;
    }
}

[JsonConverter(typeof(VersionConverter<OwnerEpoch>))]
public readonly record struct OwnerEpoch : IComparable<OwnerEpoch>, IVersion<OwnerEpoch>
{
    public OwnerEpoch(long value)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(value);
        Value = value;
    }

    public long Value { get; }
    static OwnerEpoch IVersion<OwnerEpoch>.FromValue(long value) => new(value);
    public static OwnerEpoch New() => new(1);
    public OwnerEpoch Next() => new(checked(Value + 1));
    public int CompareTo(OwnerEpoch other) => Value.CompareTo(other.Value);
    public override string ToString() => Value.ToString(CultureInfo.InvariantCulture);

    public static bool operator <(OwnerEpoch left, OwnerEpoch right) => left.Value < right.Value;
    public static bool operator >(OwnerEpoch left, OwnerEpoch right) => left.Value > right.Value;
    public static bool operator <=(OwnerEpoch left, OwnerEpoch right) => left.Value <= right.Value;
    public static bool operator >=(OwnerEpoch left, OwnerEpoch right) => left.Value >= right.Value;

    public static OwnerEpoch Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid OwnerEpoch.");

    public static OwnerEpoch Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid OwnerEpoch.");

    public static bool TryParse(string? s, IFormatProvider? provider, out OwnerEpoch result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out OwnerEpoch result) => TryParse(s, out result);
    public static bool TryParse(string? s, out OwnerEpoch result) => TryParse(s.AsSpan(), out result);

    public static bool TryParse(ReadOnlySpan<char> s, out OwnerEpoch result)
    {
        result = default;
        if (s.ContainsAnyExceptInRange('0', '9') ||
            !long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var value))
            return false;
        result = new(value);
        return true;
    }
}

[JsonConverter(typeof(VersionConverter<JournalGeneration>))]
public readonly record struct JournalGeneration : IComparable<JournalGeneration>, IVersion<JournalGeneration>
{
    public JournalGeneration(long value)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(value);
        Value = value;
    }

    public long Value { get; }
    static JournalGeneration IVersion<JournalGeneration>.FromValue(long value) => new(value);
    public static JournalGeneration New() => new(1);
    public JournalGeneration Next() => new(checked(Value + 1));
    public int CompareTo(JournalGeneration other) => Value.CompareTo(other.Value);
    public override string ToString() => Value.ToString(CultureInfo.InvariantCulture);

    public static bool operator <(JournalGeneration left, JournalGeneration right) => left.Value < right.Value;
    public static bool operator >(JournalGeneration left, JournalGeneration right) => left.Value > right.Value;
    public static bool operator <=(JournalGeneration left, JournalGeneration right) => left.Value <= right.Value;
    public static bool operator >=(JournalGeneration left, JournalGeneration right) => left.Value >= right.Value;

    public static JournalGeneration Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid JournalGeneration.");

    public static JournalGeneration Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid JournalGeneration.");

    public static bool TryParse(string? s, IFormatProvider? provider, out JournalGeneration result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out JournalGeneration result) => TryParse(s, out result);
    public static bool TryParse(string? s, out JournalGeneration result) => TryParse(s.AsSpan(), out result);

    public static bool TryParse(ReadOnlySpan<char> s, out JournalGeneration result)
    {
        result = default;
        if (s.ContainsAnyExceptInRange('0', '9') ||
            !long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var value))
            return false;
        result = new(value);
        return true;
    }
}
