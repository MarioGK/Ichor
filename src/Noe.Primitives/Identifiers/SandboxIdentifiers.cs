using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<SandboxId>))]
public readonly record struct SandboxId : IComparable<SandboxId>, ISpanParsable<SandboxId>
{
    private readonly IdText _text;
    private SandboxId(IdText text) => _text = text;
    public SandboxId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SandboxId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(SandboxId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SandboxId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxId.");

    public static SandboxId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SandboxId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SandboxId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SandboxId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out SandboxId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SandboxExternalId>))]
public readonly record struct SandboxExternalId : IComparable<SandboxExternalId>, ISpanParsable<SandboxExternalId>
{
    private readonly IdText _text;
    private SandboxExternalId(IdText text) => _text = text;
    public SandboxExternalId(string value) : this(IdText.Require(value, IdFormat.Sandbox)) { }
    public string Value => _text.Value;
    public static SandboxExternalId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("N")));

    public int CompareTo(SandboxExternalId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SandboxExternalId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxExternalId.");

    public static SandboxExternalId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxExternalId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SandboxExternalId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SandboxExternalId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SandboxExternalId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Sandbox, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out SandboxExternalId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Sandbox, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SnapshotId>))]
public readonly record struct SnapshotId : IComparable<SnapshotId>, ISpanParsable<SnapshotId>
{
    private readonly IdText _text;
    private SnapshotId(IdText text) => _text = text;
    public SnapshotId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SnapshotId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(SnapshotId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SnapshotId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SnapshotId.");

    public static SnapshotId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SnapshotId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SnapshotId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out SnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<LeaseId>))]
public readonly record struct LeaseId : IComparable<LeaseId>, ISpanParsable<LeaseId>
{
    private readonly IdText _text;
    private LeaseId(IdText text) => _text = text;
    public LeaseId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static LeaseId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(LeaseId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static LeaseId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid LeaseId.");

    public static LeaseId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid LeaseId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out LeaseId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out LeaseId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out LeaseId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out LeaseId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
