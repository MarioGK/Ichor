using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<PeerId>))]
public readonly record struct PeerId : IComparable<PeerId>, ISpanParsable<PeerId>
{
    private readonly IdText _text;
    private PeerId(IdText text) => _text = text;
    public PeerId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static PeerId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(PeerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PeerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerId.");

    public static PeerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PeerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PeerId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out PeerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out PeerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<PeerIncarnationId>))]
public readonly record struct PeerIncarnationId : IComparable<PeerIncarnationId>, ISpanParsable<PeerIncarnationId>
{
    private readonly IdText _text;
    private PeerIncarnationId(IdText text) => _text = text;
    public PeerIncarnationId(string value) : this(IdText.Require(value, IdFormat.Incarnation)) { }
    public string Value => _text.Value;
    public static PeerIncarnationId New() => new(IdText.FromValidated(IdText.NewRandomHex(8)));

    public int CompareTo(PeerIncarnationId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PeerIncarnationId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerIncarnationId.");

    public static PeerIncarnationId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerIncarnationId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PeerIncarnationId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PeerIncarnationId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out PeerIncarnationId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Incarnation, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out PeerIncarnationId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Incarnation, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<UserId>))]
public readonly record struct UserId : IComparable<UserId>, ISpanParsable<UserId>
{
    private readonly IdText _text;
    private UserId(IdText text) => _text = text;
    public UserId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static UserId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(UserId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static UserId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid UserId.");

    public static UserId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid UserId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out UserId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out UserId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out UserId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out UserId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SessionId>))]
public readonly record struct SessionId : IComparable<SessionId>, ISpanParsable<SessionId>
{
    private readonly IdText _text;
    private SessionId(IdText text) => _text = text;
    public SessionId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SessionId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(SessionId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SessionId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SessionId.");

    public static SessionId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SessionId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SessionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SessionId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SessionId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out SessionId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<RequestId>))]
public readonly record struct RequestId : IComparable<RequestId>, ISpanParsable<RequestId>
{
    private readonly IdText _text;
    private RequestId(IdText text) => _text = text;
    public RequestId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static RequestId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(RequestId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RequestId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RequestId.");

    public static RequestId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RequestId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RequestId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RequestId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out RequestId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out RequestId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
